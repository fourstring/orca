import { isPathInsideOrEqual } from '../../shared/file-access/cross-platform-path'
import { isWslUncPath } from '../../shared/file-access/wsl-paths'
import { UNTRANSLATED_GIT_OUTPUT_ENV } from '../../shared/git/commands/git-output-locale'
import type { GitExecOptions } from '../git/command-runner/git-exec-options'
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
  stepProbeTargetUp,
  type ResolvedProbeTarget
} from './inline-chat-probe-target'
import { extractInlineChatRemoteKeys } from './inline-chat-remote-url'
import {
  snapshotGitMetadataStamps,
  type CachedInlineChatIdentityEntry
} from './inline-chat-repo-identity-cache'
import {
  buildInlineChatFolderRepoKey,
  buildInlineChatGitRepoKey,
  normalizeInlineChatIdentityPath,
  parseGitRevParsePaths,
  resolveHostExecutablePath,
  translateGitToplevelToHostPath
} from './inline-chat-repo-identity-paths'
import {
  buildConfiguredBaseRefCandidates,
  resolveTrunkRef,
  type InlineChatGitExec
} from './inline-chat-trunk-ref'

export type InlineChatRepoProbeOptions = LocalGitExecOptions & {
  workspaceKind?: 'git' | 'folder'
  worktreeBaseRef?: string | null
  signal?: AbortSignal
  timeout?: number
}

export type InlineChatRepoProbeOutcome =
  | { kind: 'resolved'; entry: CachedInlineChatIdentityEntry; cacheScopes: string[] }
  | {
      kind: 'unavailable'
      identity: { kind: 'unavailable'; reason: 'wsl-skipped' | 'git-timeout' | 'git-error' }
    }

function buildGitOptions(
  cwd: string,
  options: InlineChatRepoProbeOptions,
  effectiveWslDistro?: string
): GitExecOptions {
  return {
    cwd,
    env: { ...process.env, ...UNTRANSLATED_GIT_OUTPUT_ENV, GIT_OPTIONAL_LOCKS: '0' },
    ...(effectiveWslDistro ? { wslDistro: effectiveWslDistro } : {}),
    ...(options.admissionTier ? { admissionTier: options.admissionTier } : {}),
    ...(options.canStart ? { canStart: options.canStart } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {})
  }
}

async function probeRevParseWithWslWalkUp(
  exec: InlineChatGitExec,
  workspaceRoot: string,
  target: ResolvedProbeTarget,
  options: InlineChatRepoProbeOptions,
  effectiveWslDistro?: string
): Promise<
  | { ok: true; stdout: string; target: ResolvedProbeTarget }
  | { ok: false; error: unknown; target: ResolvedProbeTarget }
> {
  try {
    const { stdout } = await exec(
      ['rev-parse', '--show-toplevel', '--git-common-dir', '--show-prefix'],
      buildGitOptions(target.probeDir, options, effectiveWslDistro)
    )
    return { ok: true, stdout, target }
  } catch (error) {
    if (isAbortError(error, options.signal)) {
      throw error
    }
    if (isWslUncPath(target.probeDir) && isMissingDirectoryError(error)) {
      const parentTarget = stepProbeTargetUp(workspaceRoot, target)
      if (parentTarget) {
        return probeRevParseWithWslWalkUp(
          exec,
          workspaceRoot,
          parentTarget,
          options,
          effectiveWslDistro
        )
      }
    }
    return { ok: false, error, target }
  }
}

function selectLocalGitCacheScopeRoot(
  workspaceRoot: string,
  normalizedWorkspace: string,
  hostRepoRoot: string,
  normalizedRepoRoot: string,
  probeDir: string
): string {
  if (isPathInsideOrEqual(normalizedWorkspace, normalizedRepoRoot)) {
    return hostRepoRoot
  }
  if (isPathInsideOrEqual(normalizedRepoRoot, normalizedWorkspace)) {
    return workspaceRoot
  }
  // Disjoint external symlink target: scope only to probeDir so workspaceRoot is never poisoned.
  return probeDir
}

function collectCacheScopes(
  workspaceRoot: string,
  initialProbeDir: string,
  finalProbeDir: string,
  localScopeRoot: string
): string[] {
  if (!isWslUncPath(workspaceRoot)) {
    return [localScopeRoot]
  }
  return initialProbeDir === finalProbeDir ? [finalProbeDir] : [finalProbeDir, initialProbeDir]
}

export async function probeInlineChatRepository(params: {
  exec: InlineChatGitExec
  workspaceRoot: string
  initialTarget: ResolvedProbeTarget
  options: InlineChatRepoProbeOptions
  effectiveWslDistro?: string
  platform: NodeJS.Platform
}): Promise<InlineChatRepoProbeOutcome> {
  const { exec, workspaceRoot, initialTarget, options, effectiveWslDistro, platform } = params
  const probeResult = await probeRevParseWithWslWalkUp(
    exec,
    workspaceRoot,
    initialTarget,
    options,
    effectiveWslDistro
  )

  if (!probeResult.ok) {
    const { error, target } = probeResult
    if (isWslSkippedError(error) || isGitTimeoutError(error, options.signal)) {
      return {
        kind: 'unavailable',
        identity: {
          kind: 'unavailable',
          reason: classifyUnavailableGitReason(error, options.signal)
        }
      }
    }
    if (isGenuineNotGitRepoError(error)) {
      const hasCorruptMarker =
        !isWslUncPath(workspaceRoot) &&
        listAncestorDirsUpTo(target.probeDir, workspaceRoot).some(hasLocalDotGitMarker)
      if (options.workspaceKind === 'git' || hasCorruptMarker) {
        return { kind: 'unavailable', identity: { kind: 'unavailable', reason: 'git-error' } }
      }
      const scopeRoot = isWslUncPath(workspaceRoot) ? target.probeDir : workspaceRoot
      const folderEntry: CachedInlineChatIdentityEntry = {
        kind: 'folder',
        repoCommonDirKey: buildInlineChatFolderRepoKey(workspaceRoot, { platform }),
        repoRoot: resolveHostExecutablePath(workspaceRoot, platform),
        normalizedRepoRoot: normalizeInlineChatIdentityPath(workspaceRoot, { platform }),
        scopeRoot
      }
      return {
        kind: 'resolved',
        entry: folderEntry,
        cacheScopes: collectCacheScopes(
          workspaceRoot,
          initialTarget.probeDir,
          target.probeDir,
          workspaceRoot
        )
      }
    }
    return { kind: 'unavailable', identity: { kind: 'unavailable', reason: 'git-error' } }
  }

  const { stdout: revParseStdout, target } = probeResult
  const parsed = parseGitRevParsePaths(revParseStdout, target.probeDir, {
    wslDistro: effectiveWslDistro
  })
  if (!parsed) {
    return { kind: 'unavailable', identity: { kind: 'unavailable', reason: 'git-error' } }
  }

  const hostRepoRoot = resolveHostExecutablePath(
    translateGitToplevelToHostPath(parsed.toplevel, target.probeDir, effectiveWslDistro),
    platform
  )
  const hostCommonDir = translateGitToplevelToHostPath(
    parsed.commonDir,
    target.probeDir,
    effectiveWslDistro
  )

  let remoteStdout: string
  let trunkRef: string | null
  try {
    const [remoteResult, resolvedTrunk] = await Promise.all([
      exec(['remote', '-v'], buildGitOptions(hostRepoRoot, options, effectiveWslDistro)),
      resolveTrunkRef(hostRepoRoot, {
        worktreeBaseRef: options.worktreeBaseRef,
        wslDistro: effectiveWslDistro,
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
    return {
      kind: 'unavailable',
      identity: {
        kind: 'unavailable',
        reason: classifyUnavailableGitReason(error, options.signal)
      }
    }
  }

  const normalizedRepoRoot = normalizeInlineChatIdentityPath(hostRepoRoot, {
    platform,
    wslDistro: effectiveWslDistro
  })
  const normalizedWorkspace = normalizeInlineChatIdentityPath(workspaceRoot, {
    platform,
    wslDistro: effectiveWslDistro
  })
  const scopeRoot = isWslUncPath(workspaceRoot)
    ? target.probeDir
    : selectLocalGitCacheScopeRoot(
        workspaceRoot,
        normalizedWorkspace,
        hostRepoRoot,
        normalizedRepoRoot,
        target.probeDir
      )
  const isDrvfsCommonDir = /^[A-Za-z]:[\\/]/.test(hostCommonDir)
  const gitEntry: CachedInlineChatIdentityEntry = {
    kind: 'git',
    repoCommonDirKey: buildInlineChatGitRepoKey(parsed.commonDir, {
      wslDistro: effectiveWslDistro,
      platform,
      caseInsensitivePosix: isDrvfsCommonDir
    }),
    repoRoot: hostRepoRoot,
    normalizedRepoRoot,
    gitCommonDir: normalizeInlineChatIdentityPath(
      effectiveWslDistro ? parsed.commonDir : hostCommonDir,
      {
        platform,
        resolveRealPath: effectiveWslDistro ? false : undefined,
        wslDistro: effectiveWslDistro,
        caseInsensitivePosix: isDrvfsCommonDir
      }
    ),
    remoteKeys: extractInlineChatRemoteKeys(remoteStdout),
    trunkRef,
    ...(effectiveWslDistro ? { wslDistro: effectiveWslDistro } : {}),
    watchedStamps: snapshotGitMetadataStamps(
      hostCommonDir,
      buildConfiguredBaseRefCandidates(options.worktreeBaseRef),
      trunkRef
    ),
    hadDotGitMarker: !isWslUncPath(scopeRoot) && hasLocalDotGitMarker(scopeRoot),
    scopeRoot
  }
  return {
    kind: 'resolved',
    entry: gitEntry,
    cacheScopes: collectCacheScopes(
      workspaceRoot,
      initialTarget.probeDir,
      target.probeDir,
      scopeRoot
    )
  }
}
