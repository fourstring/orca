import { gitExecFileAsync } from '../git/command-runner/git-exec-file'
import { isMaxBufferOverflowError } from '../git/command-runner/process-capture/max-buffer-overflow'
import { MAX_GIT_SHOW_BYTES } from '../git/source-control/git-show-max-bytes'
import {
  buildInlineChatGitExecOptions,
  readGitExitCode,
  type InlineChatGitCommandOptions
} from './inline-chat-anchor-git-exec'
import { isGitTimeoutError, isWslSkippedError } from './inline-chat-git-error-classification'
import type {
  CachedRenamePairList,
  InlineChatGitRenameCacheStore
} from './inline-chat-git-rename-cache'

export type RenameCommandConfig = {
  pass1TimeoutMs: number
  pass1MaxCount: number
  pass2TimeoutMs: number
  pass2MaxCommitCount: number
  renameLimit: number
}

export type RenameCommandContext = {
  repoRoot: string
  gitOptions: InlineChatGitCommandOptions
  cacheStore: InlineChatGitRenameCacheStore
  config: RenameCommandConfig
}

export type CachedRenameCommandOutcome<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'timed-out' }
  | { kind: 'missing' }

export type RenamePairCommandResult = CachedRenamePairList & { timedOut: boolean }

type RawGitOutcome =
  | { kind: 'ok'; stdout: string; stderr: string | undefined }
  | { kind: 'timed-out' }
  | { kind: 'missing' }

type ScopedCacheBucket<T> = {
  get: (key: string) => { hit: true; value: T } | { hit: false }
  set: (key: string, repoScopeKey: string, value: T, immutable?: boolean) => void
}

export const RENAME_GIT_CONFIG_ARGS = [
  '-c',
  'core.quotePath=false',
  '-c',
  'diff.renames=true'
] as const

function resolveRenameCacheScope(ctx: RenameCommandContext): { scopeKey: string } | null {
  const { gitOptions, repoRoot, cacheStore } = ctx
  const useCache =
    gitOptions.useCache ??
    (gitOptions.gitExec === undefined && gitOptions.gitExecBuffer === undefined)
  if (!useCache) {
    return null
  }
  const scopeKey = gitOptions.repoCommonDirKey ?? repoRoot
  cacheStore.registerRepoScopePath(scopeKey, repoRoot, gitOptions.gitCommonDir)
  return { scopeKey }
}

function isFailOpenRenameTimeout(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) {
    return false
  }
  if (isGitTimeoutError(error, signal) || isMaxBufferOverflowError(error)) {
    return true
  }
  return error instanceof Error && error.name === 'AbortError'
}

async function execRenameGitCommand(
  ctx: RenameCommandContext,
  args: string[],
  timeoutBudgetMs: number
): Promise<RawGitOutcome> {
  const { repoRoot, gitOptions } = ctx
  const exec = gitOptions.gitExec ?? gitExecFileAsync
  const timeout =
    gitOptions.timeout === undefined
      ? timeoutBudgetMs
      : Math.min(gitOptions.timeout, timeoutBudgetMs)
  try {
    const { stdout, stderr } = await exec(
      args,
      buildInlineChatGitExecOptions(
        repoRoot,
        { ...gitOptions, timeout },
        { maxBuffer: MAX_GIT_SHOW_BYTES }
      )
    )
    return { kind: 'ok', stdout, stderr }
  } catch (error) {
    if (gitOptions.signal?.aborted || isWslSkippedError(error)) {
      throw error
    }
    if (isFailOpenRenameTimeout(error, gitOptions.signal)) {
      return { kind: 'timed-out' }
    }
    if (readGitExitCode(error) === 128) {
      return { kind: 'missing' }
    }
    throw error
  }
}

export async function runCachedRenameCommand<T>(
  ctx: RenameCommandContext,
  bucket: ScopedCacheBucket<T>,
  keySuffix: string,
  args: string[],
  timeoutBudgetMs: number,
  parse: (stdout: string, stderr: string | undefined) => { value: T; immutable?: boolean }
): Promise<CachedRenameCommandOutcome<T>> {
  const cache = resolveRenameCacheScope(ctx)
  const cacheKey = cache ? `${cache.scopeKey}\0${keySuffix}` : ''
  if (cache) {
    const cached = bucket.get(cacheKey)
    if (cached.hit) {
      return { kind: 'ok', value: cached.value }
    }
  }
  const startGeneration = ctx.cacheStore.getGeneration()
  const outcome = await execRenameGitCommand(ctx, args, timeoutBudgetMs)
  if (outcome.kind !== 'ok') {
    return outcome
  }
  const parsed = parse(outcome.stdout, outcome.stderr)
  if (cache && ctx.cacheStore.getGeneration() === startGeneration) {
    bucket.set(cacheKey, cache.scopeKey, parsed.value, parsed.immutable === true)
  }
  return { kind: 'ok', value: parsed.value }
}

export function unwrapRenamePairOutcome(
  outcome: CachedRenameCommandOutcome<CachedRenamePairList>
): RenamePairCommandResult {
  return outcome.kind === 'ok'
    ? { timedOut: false, ...outcome.value }
    : { timedOut: outcome.kind === 'timed-out', renames: [], renameLimitExceeded: false }
}
