import { gitExecFileAsync } from '../git/command-runner/git-exec-file'
import { isMaxBufferOverflowError } from '../git/command-runner/process-capture/max-buffer-overflow'
import { MAX_GIT_SHOW_BYTES } from '../git/source-control/git-show-max-bytes'
import {
  batchCheckGitObjects,
  isGitCommitAncestor,
  type GitBatchCheckEntry
} from './inline-chat-anchor-git-commands'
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
import type { RenameConcurrencyLimiter } from './inline-chat-git-rename-concurrency'

export type RenameCommandConfig = {
  pass1TimeoutMs: number
  pass1MaxCount: number
  pass2TimeoutMs: number
  pass2MaxCommitCount: number
  renameLimit: number
  timeoutCooldownMs: number
  now: () => number
}

export type RenameDeadlineBudget = {
  readonly deadlineMs: number
  remainingMs: () => number
  isExpired: () => boolean
}

export type RenameCommandContext = {
  repoRoot: string
  gitOptions: InlineChatGitCommandOptions
  cacheStore: InlineChatGitRenameCacheStore
  config: RenameCommandConfig
  limiter: RenameConcurrencyLimiter
  budget?: RenameDeadlineBudget
}

export type CachedRenameCommandOutcome<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'timed-out' }
  | { kind: 'missing' }

export type RenamePairCommandResult = CachedRenamePairList & { timedOut: boolean }

export type RawRenameGitOutcome =
  | { kind: 'ok'; stdout: string; stderr: string | undefined }
  | { kind: 'timed-out'; budgetExhausted?: boolean }
  | { kind: 'missing' }

type ScopedCacheBucket<T> = {
  readonly namespace: string
  get: (key: string) => { hit: true; value: T } | { hit: false }
  set: (key: string, repoScopeKey: string, value: T, immutable?: boolean) => void
}

export const RENAME_GIT_CONFIG_ARGS = [
  '-c',
  'core.quotePath=false',
  '-c',
  'diff.renames=true',
  '-c',
  'log.showSignature=false'
] as const

const MIN_COOLDOWN_ELIGIBLE_TIMEOUT_MS = 1_000

export function formatTimeoutCooldownKey(namespace: string, cacheKey: string): string {
  return `${namespace}\0${cacheKey}`
}

export function createRenameDeadlineBudget(timeoutMs: number): RenameDeadlineBudget {
  const deadlineMs = Date.now() + Math.max(0, timeoutMs)
  return {
    deadlineMs,
    remainingMs: () => Math.max(0, deadlineMs - Date.now()),
    isExpired: () => Date.now() >= deadlineMs
  }
}

export function withRenameBudget(
  ctx: RenameCommandContext,
  budget: RenameDeadlineBudget
): RenameCommandContext {
  return { ...ctx, budget }
}

export function isCallerCancelled(gitOptions: InlineChatGitCommandOptions): boolean {
  return Boolean(gitOptions.signal?.aborted) || gitOptions.canStart?.() === false
}

export function isFailOpenRenameTimeout(
  error: unknown,
  gitOptions: InlineChatGitCommandOptions
): boolean {
  if (isCallerCancelled(gitOptions)) {
    return false
  }
  if (isGitTimeoutError(error, gitOptions.signal) || isMaxBufferOverflowError(error)) {
    return true
  }
  return error instanceof Error && error.name === 'AbortError'
}

export function resolveRenameCacheScope(ctx: RenameCommandContext): { scopeKey: string } | null {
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

function resolveEffectiveTimeoutMs(
  gitOptions: InlineChatGitCommandOptions,
  timeoutBudgetMs: number,
  budget?: RenameDeadlineBudget
): number | null {
  let effective =
    gitOptions.timeout === undefined
      ? timeoutBudgetMs
      : Math.min(gitOptions.timeout, timeoutBudgetMs)
  if (budget) {
    const remaining = budget.remainingMs()
    if (remaining <= 0) {
      return null
    }
    effective = Math.min(effective, remaining)
  }
  return effective
}

export async function execRenameGitCommand(
  ctx: RenameCommandContext,
  args: string[],
  timeoutBudgetMs: number,
  extra: { stdin?: string } = {}
): Promise<RawRenameGitOutcome> {
  const { repoRoot, gitOptions } = ctx
  if (
    !isCallerCancelled(gitOptions) &&
    resolveEffectiveTimeoutMs(gitOptions, timeoutBudgetMs, ctx.budget) === null
  ) {
    return { kind: 'timed-out', budgetExhausted: true }
  }
  return ctx.limiter.run(async () => {
    const timeout = resolveEffectiveTimeoutMs(gitOptions, timeoutBudgetMs, ctx.budget)
    if (!isCallerCancelled(gitOptions) && timeout === null) {
      return { kind: 'timed-out', budgetExhausted: true }
    }
    const effectiveTimeout = timeout ?? timeoutBudgetMs
    const exec = gitOptions.gitExec ?? gitExecFileAsync
    try {
      const { stdout, stderr } = await exec(
        args,
        buildInlineChatGitExecOptions(
          repoRoot,
          { ...gitOptions, timeout: effectiveTimeout },
          {
            maxBuffer: MAX_GIT_SHOW_BYTES,
            ...(extra.stdin !== undefined ? { stdin: extra.stdin } : {})
          }
        )
      )
      return { kind: 'ok', stdout, stderr }
    } catch (error) {
      if (isCallerCancelled(gitOptions) || isWslSkippedError(error)) {
        throw error
      }
      if (isFailOpenRenameTimeout(error, gitOptions)) {
        return {
          kind: 'timed-out',
          budgetExhausted:
            effectiveTimeout < Math.min(timeoutBudgetMs, MIN_COOLDOWN_ELIGIBLE_TIMEOUT_MS)
        }
      }
      if (readGitExitCode(error) === 128) {
        return { kind: 'missing' }
      }
      throw error
    }
  })
}

export async function runCachedRenameCommand<T>(
  ctx: RenameCommandContext,
  bucket: ScopedCacheBucket<T>,
  keySuffix: string,
  args: string[],
  timeoutBudgetMs: number,
  parse: (stdout: string, stderr: string | undefined) => { value: T; immutable?: boolean },
  extra: { stdin?: string } = {}
): Promise<CachedRenameCommandOutcome<T>> {
  const cache = resolveRenameCacheScope(ctx)
  const cacheKey = cache ? `${cache.scopeKey}\0${keySuffix}` : ''
  const cooldownKey = cache ? formatTimeoutCooldownKey(bucket.namespace, cacheKey) : ''
  if (cache) {
    const cached = bucket.get(cacheKey)
    if (cached.hit) {
      return { kind: 'ok', value: cached.value }
    }
    if (ctx.cacheStore.isTimeoutCooldownActive(cooldownKey, ctx.config.now())) {
      return { kind: 'timed-out' }
    }
  }
  const startGeneration = ctx.cacheStore.getGeneration()
  const outcome = await execRenameGitCommand(ctx, args, timeoutBudgetMs, extra)
  if (outcome.kind !== 'ok') {
    if (
      outcome.kind === 'timed-out' &&
      !outcome.budgetExhausted &&
      cache &&
      ctx.cacheStore.getGeneration() === startGeneration
    ) {
      ctx.cacheStore.recordTimeoutCooldown(
        cooldownKey,
        ctx.config.timeoutCooldownMs,
        ctx.config.now()
      )
    }
    return { kind: outcome.kind }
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

export async function runSafeBatchCheck(
  ctx: RenameCommandContext,
  specs: readonly string[]
): Promise<{ timedOut: boolean; batchMap: Map<string, GitBatchCheckEntry> | null }> {
  if (
    !isCallerCancelled(ctx.gitOptions) &&
    resolveEffectiveTimeoutMs(ctx.gitOptions, ctx.config.pass2TimeoutMs, ctx.budget) === null
  ) {
    return { timedOut: true, batchMap: null }
  }
  return ctx.limiter.run(async () => {
    const timeout = resolveEffectiveTimeoutMs(ctx.gitOptions, ctx.config.pass2TimeoutMs, ctx.budget)
    if (!isCallerCancelled(ctx.gitOptions) && timeout === null) {
      return { timedOut: true, batchMap: null }
    }
    try {
      const batchMap = await batchCheckGitObjects(ctx.repoRoot, specs, {
        ...ctx.gitOptions,
        timeout: timeout ?? ctx.config.pass2TimeoutMs
      })
      return { timedOut: false, batchMap }
    } catch (error) {
      if (isCallerCancelled(ctx.gitOptions) || isWslSkippedError(error)) {
        throw error
      }
      if (isFailOpenRenameTimeout(error, ctx.gitOptions)) {
        return { timedOut: true, batchMap: null }
      }
      throw error
    }
  })
}

export async function runSafeIsCommitAncestor(
  ctx: RenameCommandContext,
  ancestorSha: string,
  descendantSha: string
): Promise<{ timedOut: boolean; isAncestor: boolean }> {
  if (ancestorSha === descendantSha) {
    return { timedOut: false, isAncestor: true }
  }
  if (
    !isCallerCancelled(ctx.gitOptions) &&
    resolveEffectiveTimeoutMs(ctx.gitOptions, ctx.config.pass2TimeoutMs, ctx.budget) === null
  ) {
    return { timedOut: true, isAncestor: false }
  }
  return ctx.limiter.run(async () => {
    const timeout = resolveEffectiveTimeoutMs(ctx.gitOptions, ctx.config.pass2TimeoutMs, ctx.budget)
    if (!isCallerCancelled(ctx.gitOptions) && timeout === null) {
      return { timedOut: true, isAncestor: false }
    }
    try {
      const isAncestor = await isGitCommitAncestor(ctx.repoRoot, ancestorSha, descendantSha, {
        ...ctx.gitOptions,
        timeout: timeout ?? ctx.config.pass2TimeoutMs
      })
      return { timedOut: false, isAncestor }
    } catch (error) {
      if (isCallerCancelled(ctx.gitOptions) || isWslSkippedError(error)) {
        throw error
      }
      if (isFailOpenRenameTimeout(error, ctx.gitOptions)) {
        return { timedOut: true, isAncestor: false }
      }
      throw error
    }
  })
}
