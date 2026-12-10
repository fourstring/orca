import { isPathInsideOrEqual } from '../../shared/file-access/cross-platform-path'
import { isWslUncPath, parseWslUncPath } from '../../shared/file-access/wsl-paths'
import { UNTRANSLATED_GIT_OUTPUT_ENV } from '../../shared/git/commands/git-output-locale'
import type { InlineChatRepoIdentitySummary } from '../../shared/inline-chat/inline-chat-types'
import { gitExecFileAsync } from '../git/command-runner/git-exec-file'
import type { GitExecOptions } from '../git/command-runner/git-exec-options'
import { routeLocalGitOptions } from '../git/command-runner/host-routing/local-git-runtime-route'
import type { LocalGitExecOptions } from '../git/refs/resolution/repo-default-base-ref'
import {
  classifyUnavailableGitReason,
  isAbortError,
  isGenuineNotGitRepoError,
  isGitTimeoutError,
  isMissingDirectoryError,
  isWslSkippedError
} from './inline-chat-git-error-classification'
import {
  hasLocalDotGitMarker,
  listAncestorDirsUpTo,
  resolveProbeTarget,
  stepProbeTargetUp
} from './inline-chat-probe-target'
import { extractInlineChatRemoteKeys } from './inline-chat-remote-url'
import {
  createInlineChatRepoIdentityCache,
  materializeCachedIdentity,
  snapshotGitConfigStamp
} from './inline-chat-repo-identity-cache'
import {
  buildInlineChatFolderRepoKey,
  buildInlineChatGitRepoKey,
  normalizeInlineChatIdentityPath,
  parseGitRevParsePaths,
  translateGitToplevelToHostPath
} from './inline-chat-repo-identity-paths'
import { resolveTrunkRef, type InlineChatGitExec } from './inline-chat-trunk-ref'

export { extractInlineChatRemoteKeys, normalizeInlineChatRemoteKey } from './inline-chat-remote-url'
export {
  normalizeInlineChatIdentityPath,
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
    explicitWslDistro ??
    parseWslUncPath(probeDir)?.distro ??
    routeLocalGitOptions<{ cwd: string; wslDistro?: string }>({ cwd: probeDir }).wslDistro
  )
}

function buildGitOptions(
  cwd: string,
  options: ResolveInlineChatRepoIdentityOptions
): GitExecOptions {
  return {
    cwd,
    env: { ...process.env, ...UNTRANSLATED_GIT_OUTPUT_ENV, GIT_OPTIONAL_LOCKS: '0' },
    ...(options.wslDistro ? { wslDistro: options.wslDistro } : {}),
    ...(options.admissionTier ? { admissionTier: options.admissionTier } : {}),
    ...(options.canStart ? { canStart: options.canStart } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {})
  }
}

export function createInlineChatRepoIdentityResolver(
  defaults: Pick<ResolveInlineChatRepoIdentityOptions, 'gitExec' | 'platform'> = {}
): InlineChatRepoIdentityResolver {
  const cache = createInlineChatRepoIdentityCache(defaults.platform)

  const resolve = async (
    workspaceRoot: string,
    targetFilePath?: string | null,
    callerOptions: ResolveInlineChatRepoIdentityOptions = {}
  ): Promise<InlineChatRepoIdentity> => {
    const options: ResolveInlineChatRepoIdentityOptions = { ...defaults, ...callerOptions }
    const platform = options.platform ?? process.platform
    const exec = options.gitExec ?? gitExecFileAsync
    const useCache =
      callerOptions.useCache ??
      (callerOptions.gitExec === undefined || defaults.gitExec !== undefined)
    let probeTarget = resolveProbeTarget(workspaceRoot, targetFilePath, platform)
    const effectiveWslDistro = resolveEffectiveWslDistro(probeTarget.probeDir, options.wslDistro)
    const cacheMeta = {
      runtimeKey: effectiveWslDistro ? `wsl:${effectiveWslDistro.toLowerCase()}` : 'local',
      workspaceKind: options.workspaceKind,
      worktreeBaseRef: options.worktreeBaseRef?.trim() ?? '',
      platform
    }

    if (useCache) {
      const cached = cache.lookup({ ...cacheMeta, workspaceRoot, probeDir: probeTarget.probeDir })
      if (cached) {
        return materializeCachedIdentity(cached, probeTarget, workspaceRoot, platform)
      }
    }

    let revParseStdout: string
    while (true) {
      try {
        revParseStdout = (
          await exec(
            ['rev-parse', '--show-toplevel', '--git-common-dir'],
            buildGitOptions(probeTarget.probeDir, options)
          )
        ).stdout
        break
      } catch (error) {
        if (isAbortError(error, options.signal)) {
          throw error
        }
        if (isWslUncPath(probeTarget.probeDir) && isMissingDirectoryError(error)) {
          const parentTarget = stepProbeTargetUp(workspaceRoot, probeTarget)
          if (parentTarget) {
            probeTarget = parentTarget
            continue
          }
        }
        if (isWslSkippedError(error) || isGitTimeoutError(error, options.signal)) {
          return {
            kind: 'unavailable',
            reason: classifyUnavailableGitReason(error, options.signal)
          }
        }
        if (isGenuineNotGitRepoError(error)) {
          const hasCorruptMarker =
            !isWslUncPath(workspaceRoot) &&
            listAncestorDirsUpTo(probeTarget.probeDir, workspaceRoot).some(hasLocalDotGitMarker)
          if (options.workspaceKind === 'git' || hasCorruptMarker) {
            return { kind: 'unavailable', reason: 'git-error' }
          }
          const folderEntry = {
            kind: 'folder' as const,
            repoCommonDirKey: buildInlineChatFolderRepoKey(workspaceRoot, { platform }),
            repoRoot: normalizeInlineChatIdentityPath(workspaceRoot, { platform }),
            scopeRoot: workspaceRoot
          }
          if (useCache) {
            cache.store(cacheMeta, workspaceRoot, folderEntry)
          }
          return materializeCachedIdentity(folderEntry, probeTarget, workspaceRoot, platform)
        }
        return { kind: 'unavailable', reason: 'git-error' }
      }
    }

    const parsed = parseGitRevParsePaths(revParseStdout, probeTarget.probeDir)
    if (!parsed) {
      return { kind: 'unavailable', reason: 'git-error' }
    }

    const execRepoRoot = translateGitToplevelToHostPath(
      parsed.toplevel,
      probeTarget.probeDir,
      effectiveWslDistro
    )
    const hostCommonDir = translateGitToplevelToHostPath(
      parsed.commonDir,
      probeTarget.probeDir,
      effectiveWslDistro
    )

    let remoteStdout: string
    let trunkRef: string | null
    try {
      const [remoteResult, resolvedTrunk] = await Promise.all([
        exec(['remote', '-v'], buildGitOptions(execRepoRoot, options)),
        resolveTrunkRef(execRepoRoot, {
          worktreeBaseRef: options.worktreeBaseRef,
          wslDistro: options.wslDistro,
          admissionTier: options.admissionTier,
          canStart: options.canStart,
          signal: options.signal,
          timeout: options.timeout,
          gitExec: exec
        })
      ])
      remoteStdout = remoteResult.stdout
      trunkRef = resolvedTrunk
    } catch (error) {
      if (isAbortError(error, options.signal)) {
        throw error
      }
      return { kind: 'unavailable', reason: classifyUnavailableGitReason(error, options.signal) }
    }

    const repoRoot = normalizeInlineChatIdentityPath(execRepoRoot, { platform })
    const normalizedWorkspace = normalizeInlineChatIdentityPath(workspaceRoot, { platform })
    const scopeRoot = isWslUncPath(workspaceRoot)
      ? probeTarget.probeDir
      : isPathInsideOrEqual(normalizedWorkspace, repoRoot)
        ? execRepoRoot
        : workspaceRoot
    const gitEntry = {
      kind: 'git' as const,
      repoCommonDirKey: buildInlineChatGitRepoKey(parsed.commonDir, {
        wslDistro: effectiveWslDistro,
        platform
      }),
      repoRoot,
      execRepoRoot,
      gitCommonDir: normalizeInlineChatIdentityPath(
        effectiveWslDistro ? parsed.commonDir : hostCommonDir,
        { platform, resolveRealPath: effectiveWslDistro ? false : undefined }
      ),
      remoteKeys: extractInlineChatRemoteKeys(remoteStdout),
      trunkRef,
      ...(effectiveWslDistro ? { wslDistro: effectiveWslDistro } : {}),
      ...snapshotGitConfigStamp(hostCommonDir),
      scopeRoot
    }
    if (useCache) {
      cache.store(cacheMeta, scopeRoot, gitEntry)
    }
    return materializeCachedIdentity(gitEntry, probeTarget, workspaceRoot, platform)
  }

  return { resolve, invalidate: cache.invalidate }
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
