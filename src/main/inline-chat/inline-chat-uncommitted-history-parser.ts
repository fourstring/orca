import { isValidInlineChatRelativePath } from '../../shared/inline-chat/inline-chat-path-validation'

const COMMIT_HEADER_RE = /^COMMIT:([0-9a-f]{40,64})$/
const MAX_LOW_SIMILARITY_RENAME_CANDIDATES = 5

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
}

export type PlannedAnchorCommitCandidate = {
  commitSha: string
  filePath: string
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

function applyCommitChangesToPath(
  currentPath: string,
  changes: readonly GitCommitPathChange[]
): { nextPath: string; checkPaths: string[] } {
  const rename = changes.find(
    (entry): entry is Extract<GitCommitPathChange, { status: 'rename' }> =>
      entry.status === 'rename' && entry.oldPath === currentPath
  )
  if (rename) {
    return { nextPath: rename.newPath, checkPaths: [rename.newPath] }
  }
  const touched = changes.some(
    (entry) =>
      ((entry.status === 'add' || entry.status === 'modify') && entry.path === currentPath) ||
      (entry.status === 'rename' && entry.newPath === currentPath)
  )
  if (touched) {
    return { nextPath: currentPath, checkPaths: [currentPath] }
  }
  // Low-similarity `git mv` + edit (<50% similarity) emits D + A; probe small add sets with strong context matching.
  const deleted = changes.some((entry) => entry.status === 'delete' && entry.path === currentPath)
  if (deleted) {
    const addedPaths = changes
      .filter(
        (entry): entry is Extract<GitCommitPathChange, { status: 'add' }> => entry.status === 'add'
      )
      .map((entry) => entry.path)
    if (addedPaths.length > 0 && addedPaths.length <= MAX_LOW_SIMILARITY_RENAME_CANDIDATES) {
      return { nextPath: currentPath, checkPaths: addedPaths }
    }
  }
  return { nextPath: currentPath, checkPaths: [] }
}

/** Plan ordered `(commitSha, filePath)` blob checks across a commit chain, following renames. */
export function planAnchorCommitCandidates(
  initialFilePath: string,
  snapshot: GitCommitChainSnapshot
): { candidates: PlannedAnchorCommitCandidate[]; finalPath: string } {
  if (snapshot.commits.length === 0) {
    return { candidates: [], finalPath: initialFilePath }
  }
  if (snapshot.fallbackFullScan) {
    return {
      candidates: snapshot.commits.map((commit) => ({
        commitSha: commit.sha,
        filePath: initialFilePath
      })),
      finalPath: initialFilePath
    }
  }

  const candidates: PlannedAnchorCommitCandidate[] = []
  let currentPath = initialFilePath
  let startIndex = 0

  if (snapshot.truncated) {
    if (snapshot.initialChanges !== null) {
      // `git diff base commits[0]` already spans base -> commits[0], so avoid re-applying commits[0].
      const initialStep = applyCommitChangesToPath(currentPath, snapshot.initialChanges)
      currentPath = initialStep.nextPath
      for (const path of initialStep.checkPaths) {
        candidates.push({ commitSha: snapshot.commits[0].sha, filePath: path })
      }
      startIndex = 1
    } else {
      // Unborn truncated history or overflowed initial diff: inspect commits[0] unconditionally.
      const firstStep = applyCommitChangesToPath(currentPath, snapshot.commits[0].changes)
      currentPath = firstStep.nextPath
      const firstPaths = firstStep.checkPaths.length > 0 ? firstStep.checkPaths : [currentPath]
      for (const path of firstPaths) {
        candidates.push({ commitSha: snapshot.commits[0].sha, filePath: path })
      }
      startIndex = 1
    }
  }

  for (let index = startIndex; index < snapshot.commits.length; index += 1) {
    const commit = snapshot.commits[index]
    const step = applyCommitChangesToPath(currentPath, commit.changes)
    currentPath = step.nextPath
    for (const path of step.checkPaths) {
      candidates.push({ commitSha: commit.sha, filePath: path })
    }
  }

  return { candidates, finalPath: currentPath }
}
