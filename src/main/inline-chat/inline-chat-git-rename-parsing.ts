import { isValidGitCommitSha } from '../../shared/inline-chat/inline-chat-path-validation'

export type GitNameStatusChange =
  | {
      kind: 'rename' | 'copy'
      statusCode: string
      oldPath: string
      newPath: string
    }
  | {
      kind: 'other'
      statusCode: string
      path: string
    }

export type ParsedGitLogNameStatusCommit = {
  commitSha: string | null
  parentShas: string[]
  changes: GitNameStatusChange[]
}

export type Pass1RenameStep = {
  commitSha: string | null
  edgeParentSha?: string | null
  isMerge: boolean
  oldPath: string
  newPath: string
}

export type Pass1BirthInfo = {
  commitSha: string
  path: string
  parentShas: string[]
  isMerge: boolean
  isRoot: boolean
  kind: 'add' | 'copy'
}

export type Pass1LineageSummary = {
  historicalPaths: string[]
  renameSteps: Pass1RenameStep[]
  birth: Pass1BirthInfo | null
}

export type GitPathRenamePair = {
  oldPath: string
  newPath: string
}

const COMMIT_HEADER_PREFIX = 'COMMIT:'
const RENAME_OR_COPY_STATUS_RE = /^([RC])\d*$/
const SINGLE_PATH_STATUS_RE = /^[ADMTUXB]+$/
// Matches both Git 2.25 ("inexact") and Git 2.33+ ("exhaustive") under LC_ALL=C.
const RENAME_LIMIT_WARNING_RE =
  /(?:inexact|exhaustive)\s+rename detection was skipped|\brenameLimit\b/i

export function hasGitRenameLimitWarning(stderr: string | undefined): boolean {
  return typeof stderr === 'string' && stderr.length > 0 && RENAME_LIMIT_WARNING_RE.test(stderr)
}

export function isPureAddStatus(statusCode: string): boolean {
  return statusCode.length > 0 && /^A+$/.test(statusCode)
}

export function isPureDeleteStatus(statusCode: string): boolean {
  return statusCode.length > 0 && /^D+$/.test(statusCode)
}

function parseCommitHeader(headerBody: string): { commitSha: string; parentShas: string[] } | null {
  const parts = headerBody.trim().split(/\s+/).filter(Boolean)
  const commitSha = parts[0]
  if (!commitSha || !isValidGitCommitSha(commitSha)) {
    return null
  }
  const parentShas: string[] = []
  for (let index = 1; index < parts.length; index += 1) {
    const parent = parts[index]
    if (isValidGitCommitSha(parent)) {
      parentShas.push(parent)
    }
  }
  return { commitSha, parentShas }
}

function splitNulTokens(stdout: string): string[] {
  if (stdout.length === 0) {
    return []
  }
  const rawTokens = stdout.split('\0')
  if (rawTokens.at(-1) === '') {
    rawTokens.pop()
  }
  return rawTokens
}

/**
 * Parse NUL-delimited (`-z`) `git log` / `git diff-tree` `--format=COMMIT:%H %P --name-status` output.
 * Path tokens are read verbatim without trimming so spaces, quotes, tabs, colons, dashes, and UTF-8 survive intact.
 */
export function parseGitLogNameStatusZ(stdout: string): ParsedGitLogNameStatusCommit[] {
  const tokens = splitNulTokens(stdout)
  const commits: ParsedGitLogNameStatusCommit[] = []
  let current: ParsedGitLogNameStatusCommit | null = null

  const ensureCommit = (): ParsedGitLogNameStatusCommit => {
    if (!current) {
      current = { commitSha: null, parentShas: [], changes: [] }
      commits.push(current)
    }
    return current
  }

  for (let index = 0; index < tokens.length;) {
    const rawToken = tokens[index]
    if (rawToken === '') {
      index += 1
      continue
    }
    const headerOrStatus = rawToken.replace(/^(?:\r?\n)+/, '')
    if (headerOrStatus === '') {
      index += 1
      continue
    }
    if (headerOrStatus.startsWith(COMMIT_HEADER_PREFIX)) {
      const parsedHeader = parseCommitHeader(headerOrStatus.slice(COMMIT_HEADER_PREFIX.length))
      if (parsedHeader) {
        current = {
          commitSha: parsedHeader.commitSha,
          parentShas: parsedHeader.parentShas,
          changes: []
        }
        commits.push(current)
      }
      index += 1
      continue
    }

    const renameMatch = RENAME_OR_COPY_STATUS_RE.exec(headerOrStatus)
    if (renameMatch) {
      if (index + 2 >= tokens.length) {
        break
      }
      const oldPath = tokens[index + 1]
      const newPath = tokens[index + 2]
      if (oldPath.length > 0 && newPath.length > 0) {
        ensureCommit().changes.push({
          kind: renameMatch[1] === 'R' ? 'rename' : 'copy',
          statusCode: headerOrStatus,
          oldPath,
          newPath
        })
      }
      index += 3
      continue
    }

    if (SINGLE_PATH_STATUS_RE.test(headerOrStatus)) {
      if (index + 1 >= tokens.length) {
        break
      }
      const filePath = tokens[index + 1]
      if (filePath.length > 0) {
        ensureCommit().changes.push({
          kind: 'other',
          statusCode: headerOrStatus,
          path: filePath
        })
      }
      index += 2
      continue
    }

    index += 1
  }

  return commits
}

/** Parse NUL-delimited (`-z`) `git diff --name-status` / `git diff-tree --name-status` rename records. */
export function parseGitDiffRenamesZ(stdout: string): GitPathRenamePair[] {
  const renames: GitPathRenamePair[] = []
  for (const commit of parseGitLogNameStatusZ(stdout)) {
    for (const change of commit.changes) {
      if (change.kind === 'rename') {
        renames.push({ oldPath: change.oldPath, newPath: change.newPath })
      }
    }
  }
  return renames
}

/**
 * Walk first-parent `--follow` commits newest-to-oldest from `lookupPath`, stopping at the first `A` or `C`
 * birth of the tracked path so recreated filenames do not absorb prior deleted incarnations.
 */
export function extractPass1Lineage(
  commits: readonly ParsedGitLogNameStatusCommit[],
  lookupPath: string
): Pass1LineageSummary {
  const historicalSet = new Set<string>()
  const renameSteps: Pass1RenameStep[] = []
  const seenCommitShas = new Set<string>()
  let trackedPath = lookupPath
  let birth: Pass1BirthInfo | null = null

  for (const commit of commits) {
    // Under `--first-parent -m` (Git 2.25-2.30), ignore any repeated merge header after the first-parent diff.
    if (commit.commitSha !== null) {
      if (seenCommitShas.has(commit.commitSha)) {
        continue
      }
      seenCommitShas.add(commit.commitSha)
    }
    const isMerge = commit.parentShas.length >= 2
    let matchedBirth: Pass1BirthInfo | null = null
    for (const change of commit.changes) {
      if (change.kind === 'rename' && change.newPath === trackedPath) {
        if (change.oldPath !== lookupPath) {
          historicalSet.add(change.oldPath)
        }
        renameSteps.push({
          commitSha: commit.commitSha,
          edgeParentSha: commit.parentShas[0] ?? null,
          isMerge,
          oldPath: change.oldPath,
          newPath: change.newPath
        })
        trackedPath = change.oldPath
        continue
      }
      if (change.kind === 'copy' && change.newPath === trackedPath && commit.commitSha !== null) {
        matchedBirth = {
          commitSha: commit.commitSha,
          path: trackedPath,
          parentShas: [...commit.parentShas],
          isMerge,
          isRoot: commit.parentShas.length === 0,
          kind: 'copy'
        }
        break
      }
      if (
        change.kind === 'other' &&
        change.path === trackedPath &&
        isPureAddStatus(change.statusCode) &&
        commit.commitSha !== null
      ) {
        matchedBirth = {
          commitSha: commit.commitSha,
          path: trackedPath,
          parentShas: [...commit.parentShas],
          isMerge,
          isRoot: commit.parentShas.length === 0,
          kind: 'add'
        }
        break
      }
    }
    if (matchedBirth) {
      birth = matchedBirth
      break
    }
  }

  return { historicalPaths: [...historicalSet], renameSteps, birth }
}
