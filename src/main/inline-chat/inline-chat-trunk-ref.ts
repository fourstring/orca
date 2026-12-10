import { UNTRANSLATED_GIT_OUTPUT_ENV } from '../../shared/git/commands/git-output-locale'
import { isSafeGitRefName } from '../../shared/git/status/git-status-upstream-ref'
import { iterateProcessOutputLines } from '../../shared/process-observation/process-output-field-scanner'
import { gitExecFileAsync } from '../git/command-runner/git-exec-file'
import type { GitExecOptions } from '../git/command-runner/git-exec-options'
import type { LocalGitExecOptions } from '../git/refs/resolution/repo-default-base-ref'

export type InlineChatGitExec = (
  args: string[],
  options: GitExecOptions
) => Promise<{ stdout: string; stderr?: string }>

export type ResolveInlineChatTrunkRefOptions = LocalGitExecOptions & {
  worktreeBaseRef?: string | null
  signal?: AbortSignal
  timeout?: number
  gitExec?: InlineChatGitExec
}

const REMOTE_HEAD_REFS = ['refs/remotes/origin/HEAD', 'refs/remotes/upstream/HEAD'] as const
const LOCAL_DEFAULT_REFS = ['refs/heads/main', 'refs/heads/master'] as const

export const DEFAULT_TRUNK_CANDIDATE_REFS: readonly string[] = [
  ...REMOTE_HEAD_REFS,
  ...LOCAL_DEFAULT_REFS
]

type ForEachRefEntry = {
  symref: string
  objectType: string
}

/** Accept only canonical branch refs (`refs/heads/*` or `refs/remotes/<remote>/<branch>`, never `.../HEAD`). */
export function isValidInlineChatTrunkBranchRef(ref: string): boolean {
  if (!isSafeGitRefName(ref)) {
    return false
  }
  if (ref.startsWith('refs/heads/')) {
    return ref.length > 'refs/heads/'.length
  }
  if (ref.startsWith('refs/remotes/')) {
    const withoutPrefix = ref.slice('refs/remotes/'.length)
    const slashIndex = withoutPrefix.indexOf('/')
    if (slashIndex <= 0) {
      return false
    }
    const branch = withoutPrefix.slice(slashIndex + 1)
    return branch.length > 0 && branch !== 'HEAD'
  }
  return false
}

export function buildConfiguredBaseRefCandidates(
  worktreeBaseRef: string | null | undefined
): string[] {
  const trimmed = worktreeBaseRef?.trim()
  if (!trimmed) {
    return []
  }
  let rawCandidates: string[]
  if (trimmed.startsWith('refs/heads/') || trimmed.startsWith('refs/remotes/')) {
    rawCandidates = [trimmed]
  } else if (trimmed.startsWith('refs/')) {
    return []
  } else if (trimmed.includes('/')) {
    rawCandidates = [`refs/remotes/${trimmed}`, `refs/heads/${trimmed}`]
  } else {
    rawCandidates = [`refs/heads/${trimmed}`]
  }
  return rawCandidates.filter((candidate) => isSafeGitRefName(candidate))
}

function toForEachRefPattern(ref: string): string {
  // Character class forces exact matching instead of matching child refs like main/topic.
  const lastChar = ref.at(-1)
  return lastChar && lastChar !== ']' && lastChar !== '!' ? `${ref.slice(0, -1)}[${lastChar}]` : ref
}

function parseForEachRefOutput(stdout: string): Map<string, ForEachRefEntry> {
  const entries = new Map<string, ForEachRefEntry>()
  for (const line of iterateProcessOutputLines(stdout)) {
    const firstSep = line.indexOf('\0')
    if (firstSep <= 0) {
      continue
    }
    const refName = line.slice(0, firstSep)
    const secondSep = line.indexOf('\0', firstSep + 1)
    const symref = secondSep === -1 ? line.slice(firstSep + 1) : line.slice(firstSep + 1, secondSep)
    const objectType = secondSep === -1 ? '' : line.slice(secondSep + 1)
    entries.set(refName, { symref, objectType })
  }
  return entries
}

function resolveCandidateFromMap(
  entries: ReadonlyMap<string, ForEachRefEntry>,
  candidate: string,
  requireSymref: boolean
): string | null {
  const entry = entries.get(candidate)
  if (!entry || (entry.objectType && entry.objectType !== 'commit')) {
    return null
  }
  if (entry.symref) {
    return isValidInlineChatTrunkBranchRef(entry.symref) ? entry.symref : null
  }
  if (requireSymref) {
    return null
  }
  return isValidInlineChatTrunkBranchRef(candidate) ? candidate : null
}

/**
 * Resolve the repository's canonical trunk branch ref (`refs/heads/*` or `refs/remotes/*`) in priority order:
 * 1. Configured `worktreeBaseRef`
 * 2. `refs/remotes/origin/HEAD` -> `refs/remotes/upstream/HEAD`
 * 3. `refs/heads/main` -> `refs/heads/master`
 * 4. `null`
 */
export async function resolveTrunkRef(
  repoRoot: string,
  options: ResolveInlineChatTrunkRefOptions = {}
): Promise<string | null> {
  const configuredCandidates = buildConfiguredBaseRefCandidates(options.worktreeBaseRef)
  const uniqueRefs = new Set<string>([...configuredCandidates, ...DEFAULT_TRUNK_CANDIDATE_REFS])
  const patterns = [...uniqueRefs].map(toForEachRefPattern)
  const exec = options.gitExec ?? gitExecFileAsync
  const { stdout } = await exec(
    ['for-each-ref', '--format=%(refname)%00%(symref)%00%(objecttype)', ...patterns],
    {
      cwd: repoRoot,
      env: { ...process.env, ...UNTRANSLATED_GIT_OUTPUT_ENV, GIT_OPTIONAL_LOCKS: '0' },
      ...(options.wslDistro ? { wslDistro: options.wslDistro } : {}),
      ...(options.admissionTier ? { admissionTier: options.admissionTier } : {}),
      ...(options.canStart ? { canStart: options.canStart } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.timeout !== undefined ? { timeout: options.timeout } : {})
    }
  )

  const entries = parseForEachRefOutput(stdout)
  for (const candidate of configuredCandidates) {
    const resolved = resolveCandidateFromMap(entries, candidate, false)
    if (resolved) {
      return resolved
    }
  }
  for (const remoteHead of REMOTE_HEAD_REFS) {
    const resolved = resolveCandidateFromMap(entries, remoteHead, true)
    if (resolved) {
      return resolved
    }
  }
  for (const localRef of LOCAL_DEFAULT_REFS) {
    const resolved = resolveCandidateFromMap(entries, localRef, false)
    if (resolved) {
      return resolved
    }
  }
  return null
}
