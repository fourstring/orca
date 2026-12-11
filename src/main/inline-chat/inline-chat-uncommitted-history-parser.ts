import { isValidInlineChatRelativePath } from '../../shared/inline-chat/inline-chat-path-validation'

const COMMIT_HEADER_RE = /^COMMIT:([0-9a-f]{40,64})$/
const MAX_LOW_SIMILARITY_RENAME_CANDIDATES = 5
const MAX_TRACKED_PATHS = 16

export type GitCommitPathChange =
  | { status: 'add'; path: string }
  | { status: 'modify'; path: string }
  | { status: 'delete'; path: string }
  | { status: 'rename'; oldPath: string; newPath: string }

export type GitCommitChainEntry = {
  sha: string
  changes: GitCommitPathChange[]
}

export type GitCommitChainSnapshot = {
  commits: GitCommitChainEntry[]
  truncated: boolean
  initialChanges: GitCommitPathChange[] | null
  fallbackFullScan: boolean
  degraded: boolean
}

export type PlannedAnchorCommitCandidate = {
  commitSha: string
  filePath: string
}

export type PlannedAnchorCommitScan = {
  candidates: PlannedAnchorCommitCandidate[]
  finalPath: string
  fallbackPaths: string[]
  anyTrackedPathTouched: boolean
  degraded: boolean
}

function parseChangeEntry(
  tokens: readonly string[],
  statusToken: string,
  index: number
): { change: GitCommitPathChange | null; nextIndex: number } {
  const code = statusToken[0]
  if (code === 'R' || code === 'C') {
    const oldPath = tokens[index + 1]
    const newPath = tokens[index + 2]
    if (oldPath === undefined || newPath === undefined) {
      return { change: null, nextIndex: tokens.length }
    }
    const valid = isValidInlineChatRelativePath(oldPath) && isValidInlineChatRelativePath(newPath)
    if (!valid) {
      return { change: null, nextIndex: index + 3 }
    }
    return {
      change:
        code === 'R' ? { status: 'rename', oldPath, newPath } : { status: 'add', path: newPath },
      nextIndex: index + 3
    }
  }
  const path = tokens[index + 1]
  if (path === undefined) {
    return { change: null, nextIndex: tokens.length }
  }
  if (!isValidInlineChatRelativePath(path)) {
    return { change: null, nextIndex: index + 2 }
  }
  const status = code === 'D' ? 'delete' : code === 'A' ? 'add' : 'modify'
  return {
    change: { status, path },
    nextIndex: index + 2
  }
}

/** Parse `git log --format=COMMIT:%H --name-status -z -m` output, coalescing merge-parent blocks by commit SHA. */
export function parseGitLogNameStatusNullOutput(stdout: string): GitCommitChainEntry[] {
  if (stdout.length === 0) {
    return []
  }
  const tokens = stdout.split('\0')
  const entries: GitCommitChainEntry[] = []
  let current: GitCommitChainEntry | null = null
  let index = 0

  while (index < tokens.length) {
    const rawToken = tokens[index]
    const token = rawToken.startsWith('\n') ? rawToken.slice(1) : rawToken
    if (token.length === 0) {
      index += 1
      continue
    }
    const headerMatch = COMMIT_HEADER_RE.exec(token)
    if (headerMatch) {
      const sha = headerMatch[1]
      if (!current || current.sha !== sha) {
        current = { sha, changes: [] }
        entries.push(current)
      }
      index += 1
      continue
    }
    const parsed = parseChangeEntry(tokens, token, index)
    if (current && parsed.change) {
      current.changes.push(parsed.change)
    }
    index = parsed.nextIndex
  }
  return entries
}

/** Parse `git diff --name-status -M -z` output into normalized path changes. */
export function parseGitDiffNameStatusNullOutput(stdout: string): GitCommitPathChange[] {
  if (stdout.length === 0) {
    return []
  }
  const tokens = stdout.split('\0')
  const changes: GitCommitPathChange[] = []
  let index = 0
  while (index < tokens.length) {
    const statusToken = tokens[index]
    if (statusToken.length === 0) {
      index += 1
      continue
    }
    const parsed = parseChangeEntry(tokens, statusToken, index)
    if (parsed.change) {
      changes.push(parsed.change)
    }
    index = parsed.nextIndex
  }
  return changes
}

/** Resolve a staged rename target (or unique low-similarity D+A destination) from cached staged diff entries. */
export function findStagedRenameTarget(
  changes: readonly GitCommitPathChange[] | null,
  sourcePath: string
): string | null {
  if (!changes) {
    return null
  }
  const rename = changes.find(
    (entry): entry is Extract<GitCommitPathChange, { status: 'rename' }> =>
      entry.status === 'rename' && entry.oldPath === sourcePath
  )
  if (rename) {
    return rename.newPath
  }
  const deleted = changes.some((entry) => entry.status === 'delete' && entry.path === sourcePath)
  if (!deleted) {
    return null
  }
  const added = changes.filter(
    (entry): entry is Extract<GitCommitPathChange, { status: 'add' }> => entry.status === 'add'
  )
  return added.length === 1 ? added[0].path : null
}

function addBoundedPath(trackedPaths: Set<string>, path: string): boolean {
  if (trackedPaths.has(path)) {
    return false
  }
  if (trackedPaths.size >= MAX_TRACKED_PATHS) {
    return true
  }
  trackedPaths.add(path)
  return false
}

/**
 * Evaluate a commit's path changes against all tracked paths without dropping `oldPath` across
 * parallel merge-DAG branches, and collect deduplicated paths to inspect in this commit.
 */
function applyCommitChangesToTrackedPaths(
  trackedPaths: Set<string>,
  preferredPath: string,
  changes: readonly GitCommitPathChange[]
): { nextPreferred: string; checkPaths: string[]; touchedAny: boolean; overflowed: boolean } {
  const snapshotPaths = [...trackedPaths]
  const checkPaths: string[] = []
  const seenChecks = new Set<string>()
  const addCheck = (path: string): void => {
    if (!seenChecks.has(path)) {
      seenChecks.add(path)
      checkPaths.push(path)
    }
  }
  const addedPaths = changes
    .filter(
      (entry): entry is Extract<GitCommitPathChange, { status: 'add' }> => entry.status === 'add'
    )
    .map((entry) => entry.path)

  let nextPreferred = preferredPath
  let touchedAny = false
  let overflowed = false
  for (const tracked of snapshotPaths) {
    let hadRenameFromTracked = false
    for (const entry of changes) {
      if (entry.status === 'rename' && entry.oldPath === tracked) {
        hadRenameFromTracked = true
        touchedAny = true
        overflowed = addBoundedPath(trackedPaths, entry.newPath) || overflowed
        addCheck(entry.newPath)
        if (tracked === nextPreferred) {
          nextPreferred = entry.newPath
        }
      }
    }
    const touched = changes.some(
      (entry) =>
        ((entry.status === 'add' || entry.status === 'modify') && entry.path === tracked) ||
        (entry.status === 'rename' && entry.newPath === tracked)
    )
    if (touched) {
      touchedAny = true
      addCheck(tracked)
    }
    if (!hadRenameFromTracked) {
      const deleted = changes.some((entry) => entry.status === 'delete' && entry.path === tracked)
      if (deleted) {
        touchedAny = true
        if (addedPaths.length === 1) {
          overflowed = addBoundedPath(trackedPaths, addedPaths[0]) || overflowed
          addCheck(addedPaths[0])
          if (tracked === nextPreferred) {
            nextPreferred = addedPaths[0]
          }
        } else if (
          addedPaths.length > 1 &&
          addedPaths.length <= MAX_LOW_SIMILARITY_RENAME_CANDIDATES
        ) {
          for (const addedPath of addedPaths) {
            addCheck(addedPath)
          }
        }
      }
    }
  }
  return { nextPreferred, checkPaths, touchedAny, overflowed }
}

function buildFallbackPaths(
  preferredPath: string,
  initialFilePath: string,
  trackedPaths: ReadonlySet<string>
): string[] {
  const ordered = new Set<string>([preferredPath, initialFilePath])
  for (const path of trackedPaths) {
    ordered.add(path)
  }
  return [...ordered]
}

/** Plan deduplicated `(commitSha, filePath)` blob checks across a commit DAG, preserving branch-parallel paths. */
export function planAnchorCommitCandidates(
  initialFilePath: string,
  snapshot: GitCommitChainSnapshot
): PlannedAnchorCommitScan {
  if (snapshot.commits.length === 0) {
    return {
      candidates: [],
      finalPath: initialFilePath,
      fallbackPaths: [initialFilePath],
      anyTrackedPathTouched: false,
      degraded: snapshot.degraded
    }
  }
  if (snapshot.fallbackFullScan) {
    return {
      candidates: snapshot.commits.map((commit) => ({
        commitSha: commit.sha,
        filePath: initialFilePath
      })),
      finalPath: initialFilePath,
      fallbackPaths: [initialFilePath],
      anyTrackedPathTouched: true,
      degraded: true
    }
  }

  const candidates: PlannedAnchorCommitCandidate[] = []
  const trackedPaths = new Set<string>([initialFilePath])
  let preferredPath = initialFilePath
  let anyTrackedPathTouched = false
  let degraded = snapshot.degraded
  let startIndex = 0

  if (snapshot.truncated) {
    // `git diff base commits[0]` already spans base -> commits[0]; otherwise inspect commits[0] unconditionally.
    const changesForFirst = snapshot.initialChanges ?? snapshot.commits[0].changes
    const firstStep = applyCommitChangesToTrackedPaths(trackedPaths, preferredPath, changesForFirst)
    preferredPath = firstStep.nextPreferred
    anyTrackedPathTouched = anyTrackedPathTouched || firstStep.touchedAny
    degraded = degraded || firstStep.overflowed
    const firstPaths =
      snapshot.initialChanges !== null
        ? firstStep.checkPaths
        : [...new Set<string>([...firstStep.checkPaths, ...trackedPaths])]
    for (const path of firstPaths) {
      candidates.push({ commitSha: snapshot.commits[0].sha, filePath: path })
    }
    startIndex = 1
  }

  for (let index = startIndex; index < snapshot.commits.length; index += 1) {
    const commit = snapshot.commits[index]
    const step = applyCommitChangesToTrackedPaths(trackedPaths, preferredPath, commit.changes)
    preferredPath = step.nextPreferred
    anyTrackedPathTouched = anyTrackedPathTouched || step.touchedAny
    degraded = degraded || step.overflowed
    for (const path of step.checkPaths) {
      candidates.push({ commitSha: commit.sha, filePath: path })
    }
  }

  return {
    candidates,
    finalPath: preferredPath,
    fallbackPaths: buildFallbackPaths(preferredPath, initialFilePath, trackedPaths),
    anyTrackedPathTouched,
    degraded
  }
}
