import { isPathInsideOrEqual } from '../../shared/file-access/cross-platform-path'
import { isWslUncPath } from '../../shared/file-access/wsl-paths'
import {
  classifyUnavailableGitReason,
  isAbortError,
  isGenuineNotGitRepoError,
  isGitTimeoutError,
  isWslSkippedError,
  throwIfInlineChatAborted
} from './inline-chat-git-error-classification'
import {
  hasLocalDotGitMarker,
  listAncestorDirsUpTo,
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
  canUseHostRealPath,
  normalizeInlineChatIdentityPath,
  normalizeInlineChatLexicalPath,
  parseGitRevParsePaths,
  resolveHostExecutablePath,
  resolveRealPathAsync,
  translateGitToplevelToHostPath
} from './inline-chat-repo-identity-paths'
import {
  buildRepoProbeGitOptions,
  probeRevParseWithWslWalkUp,
  type InlineChatRepoProbeOptions
} from './inline-chat-repo-identity-cache-entry'
import {
  buildConfiguredBaseRefCandidates,
  resolveTrunkRef,
  type InlineChatGitExec
} from './inline-chat-trunk-ref'

export type { InlineChatRepoProbeOptions }

export type InlineChatRepoProbeOutcome =
  | { kind: 'resolved'; entry: CachedInlineChatIdentityEntry; cacheScopes: string[] }
  | {
      kind: 'unavailable'
      identity: { kind: 'unavailable'; reason: 'wsl-skipped' | 'git-timeout' | 'git-error' }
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
  throwIfInlineChatAborted(options.signal)
  const probeResult = await probeRevParseWithWslWalkUp(
    exec,
    workspaceRoot,
    initialTarget,
    options,
    effectiveWslDistro
  )

  if (!probeResult.ok) {
    const { error, target } = probeResult
    if (isAbortError(error, options.signal)) {
      throw error
    }
    throwIfInlineChatAborted(options.signal)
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
        (
          await Promise.all(
            listAncestorDirsUpTo(target.probeDir, workspaceRoot).map(hasLocalDotGitMarker)
          )
        ).some(Boolean)
      if (options.workspaceKind === 'git' || hasCorruptMarker) {
        return { kind: 'unavailable', identity: { kind: 'unavailable', reason: 'git-error' } }
      }
      const scopeRoot = isWslUncPath(workspaceRoot) ? target.probeDir : workspaceRoot
      const [repoCommonDirKey, repoRoot, normalizedRepoRoot] = await Promise.all([
        buildInlineChatFolderRepoKey(workspaceRoot, { platform }),
        resolveHostExecutablePath(workspaceRoot, platform),
        normalizeInlineChatIdentityPath(workspaceRoot, { platform })
      ])
      throwIfInlineChatAborted(options.signal)
      const lexicalWorkspace = normalizeInlineChatLexicalPath(workspaceRoot, { platform })
      const folderEntry: CachedInlineChatIdentityEntry = {
        kind: 'folder',
        repoCommonDirKey,
        repoRoot,
        normalizedRepoRoot,
        scopeRoot,
        aliasPaths:
          lexicalWorkspace === workspaceRoot ? [workspaceRoot] : [workspaceRoot, lexicalWorkspace]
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

  throwIfInlineChatAborted(options.signal)
  const { stdout: revParseStdout, target } = probeResult
  const resolvedCwd = canUseHostRealPath(target.probeDir, process.platform)
    ? ((await resolveRealPathAsync(target.probeDir)) ?? target.probeDir)
    : target.probeDir
  throwIfInlineChatAborted(options.signal)
  const parsed = parseGitRevParsePaths(revParseStdout, target.probeDir, {
    wslDistro: effectiveWslDistro,
    resolvedCwd
  })
  if (!parsed) {
    return { kind: 'unavailable', identity: { kind: 'unavailable', reason: 'git-error' } }
  }

  const hostRepoRoot = await resolveHostExecutablePath(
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
      exec(['remote', '-v'], buildRepoProbeGitOptions(hostRepoRoot, options, effectiveWslDistro)),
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

  const [normalizedRepoRoot, normalizedWorkspace] = await Promise.all([
    normalizeInlineChatIdentityPath(hostRepoRoot, {
      platform,
      wslDistro: effectiveWslDistro
    }),
    normalizeInlineChatIdentityPath(workspaceRoot, {
      platform,
      wslDistro: effectiveWslDistro
    })
  ])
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
  const [repoCommonDirKey, gitCommonDir, watchedStamps, hadDotGitMarker] = await Promise.all([
    buildInlineChatGitRepoKey(parsed.commonDir, {
      wslDistro: effectiveWslDistro,
      platform,
      caseInsensitivePosix: isDrvfsCommonDir
    }),
    normalizeInlineChatIdentityPath(effectiveWslDistro ? parsed.commonDir : hostCommonDir, {
      platform,
      resolveRealPath: effectiveWslDistro ? false : undefined,
      wslDistro: effectiveWslDistro,
      caseInsensitivePosix: isDrvfsCommonDir
    }),
    snapshotGitMetadataStamps(
      hostCommonDir,
      buildConfiguredBaseRefCandidates(options.worktreeBaseRef),
      trunkRef
    ),
    isWslUncPath(scopeRoot) ? Promise.resolve(false) : hasLocalDotGitMarker(scopeRoot)
  ])
  throwIfInlineChatAborted(options.signal)
  const lexicalWorkspace = normalizeInlineChatLexicalPath(workspaceRoot, {
    platform,
    wslDistro: effectiveWslDistro
  })
  const gitEntry: CachedInlineChatIdentityEntry = {
    kind: 'git',
    repoCommonDirKey,
    repoRoot: hostRepoRoot,
    normalizedRepoRoot,
    gitCommonDir,
    remoteKeys: extractInlineChatRemoteKeys(remoteStdout),
    trunkRef,
    ...(effectiveWslDistro ? { wslDistro: effectiveWslDistro } : {}),
    watchedStamps,
    hadDotGitMarker,
    scopeRoot,
    aliasPaths:
      lexicalWorkspace === workspaceRoot ? [workspaceRoot] : [workspaceRoot, lexicalWorkspace]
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
