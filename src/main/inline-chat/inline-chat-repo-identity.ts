import {
  InFlightPromiseDedupe,
  stableInFlightKey
} from '../../shared/concurrency/in-flight-promise-dedupe'
import { parseWslUncPath } from '../../shared/file-access/wsl-paths'
import type { InlineChatRepoIdentitySummary } from '../../shared/inline-chat/inline-chat-types'
import { gitExecFileAsync } from '../git/command-runner/git-exec-file'
import { routeLocalGitOptions } from '../git/command-runner/host-routing/local-git-runtime-route'
import type { LocalGitExecOptions } from '../git/refs/resolution/repo-default-base-ref'
import { throwIfInlineChatAborted } from './inline-chat-git-error-classification'
import { computeLexicalProbeDir, resolveProbeTarget } from './inline-chat-probe-target'
import {
  createInlineChatRepoIdentityCache,
  materializeCachedIdentity
} from './inline-chat-repo-identity-cache'
import {
  normalizeInlineChatIdentityPath,
  normalizeInlineChatLexicalPath
} from './inline-chat-repo-identity-paths'
import {
  probeInlineChatRepository,
  type InlineChatRepoProbeOutcome
} from './inline-chat-repo-probe'
import type { InlineChatGitExec } from './inline-chat-trunk-ref'

export { extractInlineChatRemoteKeys, normalizeInlineChatRemoteKey } from './inline-chat-remote-url'
export {
  normalizeInlineChatIdentityPath,
  normalizeInlineChatLexicalPath,
  parseGitRevParsePaths,
  type ParsedGitRevParsePaths
} from './inline-chat-repo-identity-paths'
export {
  isValidInlineChatTrunkBranchRef,
  resolveTrunkRef,
  type InlineChatGitExec,
  type ResolveInlineChatTrunkRefOptions
} from './inline-chat-trunk-ref'

export type InlineChatWorkspaceKind = 'git' | 'folder'

export type ResolveInlineChatRepoIdentityOptions = LocalGitExecOptions & {
  workspaceKind?: InlineChatWorkspaceKind
  worktreeBaseRef?: string | null
  signal?: AbortSignal
  timeout?: number
  gitExec?: InlineChatGitExec
  platform?: NodeJS.Platform
  useCache?: boolean
}

export type InlineChatGitRepoIdentity = {
  kind: 'git'
  repoCommonDirKey: string
  repoRoot: string
  gitCommonDir: string
  remoteKeys: string[]
  trunkRef: string | null
  anchorFilePath: string | null
  wslDistro?: string
}

export type InlineChatFolderRepoIdentity = {
  kind: 'folder'
  repoCommonDirKey: string
  repoRoot: string
  remoteKeys: []
  trunkRef: null
  anchorFilePath: string | null
}

export type InlineChatUnavailableRepoIdentity = {
  kind: 'unavailable'
  reason: 'wsl-skipped' | 'git-timeout' | 'git-error'
}

export type InlineChatRepoIdentity =
  | InlineChatGitRepoIdentity
  | InlineChatFolderRepoIdentity
  | InlineChatUnavailableRepoIdentity

export type InlineChatRepoIdentityResolver = {
  resolve: (
    workspaceRoot: string,
    targetFilePath?: string | null,
    options?: ResolveInlineChatRepoIdentityOptions
  ) => Promise<InlineChatRepoIdentity>
  invalidate: (repoOrWorkspacePath?: string) => void
}

export function toInlineChatRepoIdentitySummary(
  identity: InlineChatRepoIdentity
): InlineChatRepoIdentitySummary {
  if (identity.kind === 'git') {
    return {
      kind: 'git',
      repoCommonDirKey: identity.repoCommonDirKey,
      remoteKeys: identity.remoteKeys
    }
  }
  if (identity.kind === 'folder') {
    return { kind: 'folder', repoCommonDirKey: identity.repoCommonDirKey, remoteKeys: [] }
  }
  return { kind: 'unavailable', reason: identity.reason }
}

function resolveEffectiveWslDistro(
  probeDir: string,
  explicitWslDistro?: string
): string | undefined {
  return (
    parseWslUncPath(probeDir)?.distro ??
    explicitWslDistro ??
    routeLocalGitOptions<{ cwd: string; wslDistro?: string }>({ cwd: probeDir }).wslDistro
  )
}

export function createInlineChatRepoIdentityResolver(
  defaults: Pick<ResolveInlineChatRepoIdentityOptions, 'gitExec' | 'platform'> = {}
): InlineChatRepoIdentityResolver {
  const cache = createInlineChatRepoIdentityCache(defaults.platform)
  const lexicalInFlight = new InFlightPromiseDedupe<InlineChatRepoProbeOutcome>()
  const probeInFlight = new InFlightPromiseDedupe<InlineChatRepoProbeOutcome>()
  let invalidationGeneration = 0

  const invalidate = (repoOrWorkspacePath?: string): void => {
    invalidationGeneration += 1
    lexicalInFlight.clear()
    probeInFlight.clear()
    cache.invalidate(repoOrWorkspacePath)
  }

  const resolve = async (
    workspaceRoot: string,
    targetFilePath?: string | null,
    callerOptions: ResolveInlineChatRepoIdentityOptions = {}
  ): Promise<InlineChatRepoIdentity> => {
    const options: ResolveInlineChatRepoIdentityOptions = { ...defaults, ...callerOptions }
    throwIfInlineChatAborted(options.signal)
    const platform = options.platform ?? process.platform
    const exec = options.gitExec ?? gitExecFileAsync
    const useCache = callerOptions.useCache ?? callerOptions.gitExec === undefined
    const canCoalesce =
      useCache && !options.signal && !options.canStart && options.timeout === undefined
    const lexicalProbeDir = computeLexicalProbeDir(workspaceRoot, targetFilePath)
    const initialTargetPromise = resolveProbeTarget(workspaceRoot, targetFilePath, platform)

    const resolveOrProbeEntry = async (): Promise<InlineChatRepoProbeOutcome> => {
      const initialTarget = await initialTargetPromise
      throwIfInlineChatAborted(options.signal)
      const effectiveWslDistro = resolveEffectiveWslDistro(
        initialTarget.probeDir,
        options.wslDistro
      )
      const cacheMeta = {
        runtimeKey: effectiveWslDistro ? `wsl:${effectiveWslDistro.trim().toLowerCase()}` : 'local',
        workspaceKind: options.workspaceKind,
        worktreeBaseRef: options.worktreeBaseRef?.trim() ?? '',
        platform
      }

      if (useCache) {
        const cached = await cache.lookup(
          {
            ...cacheMeta,
            workspaceRoot,
            probeDir: initialTarget.probeDir
          },
          options.signal
        )
        throwIfInlineChatAborted(options.signal)
        if (cached) {
          return { kind: 'resolved', entry: cached, cacheScopes: [] }
        }
      }

      const startGeneration = invalidationGeneration
      const runProbe = async (): Promise<InlineChatRepoProbeOutcome> => {
        throwIfInlineChatAborted(options.signal)
        if (useCache) {
          const cached = await cache.lookup(
            {
              ...cacheMeta,
              workspaceRoot,
              probeDir: initialTarget.probeDir
            },
            options.signal
          )
          throwIfInlineChatAborted(options.signal)
          if (cached) {
            return { kind: 'resolved', entry: cached, cacheScopes: [] }
          }
        }
        const outcome = await probeInlineChatRepository({
          exec,
          workspaceRoot,
          initialTarget,
          options,
          effectiveWslDistro,
          platform
        })
        throwIfInlineChatAborted(options.signal)
        if (useCache && outcome.kind === 'resolved' && startGeneration === invalidationGeneration) {
          const canCommit = (): boolean => startGeneration === invalidationGeneration
          for (const scope of outcome.cacheScopes) {
            await cache.store(cacheMeta, scope, outcome.entry, canCommit)
          }
        }
        return outcome
      }

      if (!canCoalesce) {
        return runProbe()
      }
      const [normalizedWorkspaceRoot, normalizedProbeDir] = await Promise.all([
        normalizeInlineChatIdentityPath(workspaceRoot, {
          platform,
          wslDistro: effectiveWslDistro
        }),
        normalizeInlineChatIdentityPath(initialTarget.probeDir, {
          platform,
          wslDistro: effectiveWslDistro
        })
      ])
      const probeKey = stableInFlightKey([
        cacheMeta.runtimeKey,
        cacheMeta.workspaceKind ?? 'auto',
        cacheMeta.worktreeBaseRef,
        normalizedWorkspaceRoot,
        normalizedProbeDir
      ])
      return probeInFlight.run(probeKey, runProbe)
    }

    let outcomePromise: Promise<InlineChatRepoProbeOutcome>
    if (canCoalesce && lexicalProbeDir !== null) {
      const lexicalWslDistro = resolveEffectiveWslDistro(lexicalProbeDir, options.wslDistro)
      const lexicalKey = stableInFlightKey([
        lexicalWslDistro ? `wsl:${lexicalWslDistro.trim().toLowerCase()}` : 'local',
        options.workspaceKind ?? 'auto',
        options.worktreeBaseRef?.trim() ?? '',
        normalizeInlineChatLexicalPath(workspaceRoot, {
          platform,
          wslDistro: lexicalWslDistro
        }),
        normalizeInlineChatLexicalPath(lexicalProbeDir, {
          platform,
          wslDistro: lexicalWslDistro
        })
      ])
      outcomePromise = lexicalInFlight.run(lexicalKey, resolveOrProbeEntry)
    } else {
      outcomePromise = resolveOrProbeEntry()
    }

    const [initialTarget, outcome] = await Promise.all([initialTargetPromise, outcomePromise])
    throwIfInlineChatAborted(options.signal)
    if (outcome.kind === 'unavailable') {
      return outcome.identity
    }
    const materialized = await materializeCachedIdentity(
      outcome.entry,
      initialTarget,
      workspaceRoot,
      platform
    )
    throwIfInlineChatAborted(options.signal)
    return materialized
  }

  return { resolve, invalidate }
}

const defaultResolver = createInlineChatRepoIdentityResolver()

export function resolveInlineChatRepoIdentity(
  workspaceRoot: string,
  targetFilePath?: string | null,
  options?: ResolveInlineChatRepoIdentityOptions
): Promise<InlineChatRepoIdentity> {
  return defaultResolver.resolve(workspaceRoot, targetFilePath, options)
}

export function invalidateInlineChatRepoIdentityCache(repoOrWorkspacePath?: string): void {
  defaultResolver.invalidate(repoOrWorkspacePath)
}
