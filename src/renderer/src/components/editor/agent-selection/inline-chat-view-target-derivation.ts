import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type {
  GitStagingArea,
  GitDiffReadProof,
  GitStatusEntry
} from '../../../../../shared/git/status/git-status-types'
import {
  isValidGitCommitSha,
  validateInlineChatRelativePath
} from '../../../../../shared/inline-chat/inline-chat-path-validation'
import type { InlineChatViewTarget } from '../../../../../shared/inline-chat/inline-chat-types'
import { isFolderRepo } from '../../../../../shared/repository/repo-kind'
import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../../../shared/workspace/identity/floating-workspace-id'
import { parseWorkspaceKey } from '../../../../../shared/workspace/identity/workspace-scope'
import {
  findIndexedDetectedWorktrees,
  findIndexedWorktrees,
  resolveIndexedWorktreeOwner
} from '@/lib/workspace/ownership/worktree-runtime-owner-index'
import type { WorktreeOperationRouteState } from '@/lib/workspace/ownership/worktree-operation-route'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { AppState } from '@/store/types'
import {
  selectDetectedWorktreesByRepo,
  selectWorktreesByRepo
} from '@/store/workspaces/catalog/workspace-record-fields'
import {
  canonicalHostIdForKnownWorktree,
  resolveVerifiedInlineChatHostId
} from './inline-chat-selection-host-verification'

export type InlineChatViewTargetState = Pick<AppState, 'repos'> &
  Partial<Pick<WorktreeOperationRouteState, 'worktreesByRepo' | 'detectedWorktreesByRepo'>> &
  Partial<
    Pick<
      AppState,
      'gitStatusHeadByWorktree' | 'gitBranchCompareSummaryByWorktree' | 'gitStatusByWorktree'
    >
  >

export function normalizeValidGitCommitSha(candidate: string | null | undefined): string | null {
  const trimmed = candidate?.trim().toLowerCase()
  return trimmed && isValidGitCommitSha(trimmed) ? trimmed : null
}

export function fileRepositoryHead(proof: GitDiffReadProof | undefined, path: string) {
  return proof?.submoduleRoot && path.startsWith(`${proof.submoduleRoot}/`)
    ? (normalizeValidGitCommitSha(proof.headSha) ?? undefined)
    : undefined
}

export function isValidInlineChatViewTarget(viewTarget: InlineChatViewTarget): boolean {
  if (viewTarget.kind === 'commit') {
    return isValidGitCommitSha(viewTarget.commitSha)
  }
  if (viewTarget.kind === 'index' || viewTarget.kind === 'working-tree') {
    return viewTarget.headSha === null || isValidGitCommitSha(viewTarget.headSha)
  }
  return true
}

function isNonGitFolderWorkspace(
  state: InlineChatViewTargetState,
  worktreeId: string,
  knownWorktree: { readonly repoId?: string } | undefined
): boolean {
  if (
    worktreeId === FLOATING_TERMINAL_WORKTREE_ID ||
    parseWorkspaceKey(worktreeId)?.type === 'folder'
  ) {
    return true
  }
  const repoId = knownWorktree?.repoId
  if (!repoId) {
    return false
  }
  const repo = state.repos.find((candidate) => candidate.id === repoId)
  return repo !== undefined && isFolderRepo(repo)
}

export function isSoleOwnerWorktreeForHost(
  state: InlineChatViewTargetState,
  worktreeId: string,
  hostId: ExecutionHostId
): boolean {
  const worktreesByRepo = selectWorktreesByRepo(state)
  if (resolveIndexedWorktreeOwner(worktreesByRepo, worktreeId).kind === 'ambiguous') {
    return false
  }
  const listed = findIndexedWorktrees(worktreesByRepo, worktreeId)
  const detected = findIndexedDetectedWorktrees(selectDetectedWorktreesByRepo(state), worktreeId)
  let matchedOwnerHost = false
  for (const row of [...listed, ...detected]) {
    const rowHost = canonicalHostIdForKnownWorktree(row)
    if (!rowHost || rowHost !== hostId) {
      return false
    }
    matchedOwnerHost = true
  }
  return matchedOwnerHost
}

export function resolveStatusRenameOldPaths(
  state: InlineChatViewTargetState,
  worktreeId: string,
  hostId: ExecutionHostId,
  currentPath: string,
  entries: readonly GitStatusEntry[] | undefined = state.gitStatusByWorktree?.[worktreeId]
) {
  let stagedOldPath: string | null = null
  let unstagedOldPath: string | null = null
  if (entries?.length && isSoleOwnerWorktreeForHost(state, worktreeId, hostId)) {
    for (const entry of entries) {
      if (entry.path !== currentPath || entry.status !== 'renamed' || !entry.oldPath) {
        continue
      }
      const valid = validateInlineChatRelativePath(entry.oldPath)
      if (!valid.ok || valid.path === currentPath) {
        continue
      }
      if (entry.area === 'staged') {
        stagedOldPath ??= valid.path
      } else {
        unstagedOldPath ??= valid.path
      }
    }
  }
  return { stagedOldPath, workingTreeOldPath: unstagedOldPath ?? stagedOldPath }
}

function resolveKnownHeadSha(
  state: InlineChatViewTargetState,
  worktreeId: string,
  soleOwner: boolean,
  knownWorktree: { readonly head?: string } | undefined
): string | null {
  const hostQualifiedHead = normalizeValidGitCommitSha(knownWorktree?.head)
  // Cross-host twins share id-only git status/branch summary maps; trust only host-qualified HEAD.
  if (!soleOwner) {
    return hostQualifiedHead
  }
  return (
    normalizeValidGitCommitSha(state.gitStatusHeadByWorktree?.[worktreeId]) ??
    hostQualifiedHead ??
    normalizeValidGitCommitSha(state.gitBranchCompareSummaryByWorktree?.[worktreeId]?.headOid)
  )
}

function deriveDiffViewTarget(
  openFile: OpenFile,
  side: 'original' | 'modified',
  headSha: string | null,
  requireVerifiedHead: boolean,
  combinedSectionArea?: GitStagingArea | null
): InlineChatViewTarget | null {
  switch (openFile.diffSource) {
    case 'commit':
    case 'combined-commit': {
      const sha =
        side === 'original'
          ? normalizeValidGitCommitSha(openFile.commitCompare?.parentOid)
          : normalizeValidGitCommitSha(openFile.commitCompare?.commitOid)
      return sha ? { kind: 'commit', commitSha: sha } : null
    }
    case 'branch':
    case 'combined-branch': {
      const sha =
        side === 'original'
          ? normalizeValidGitCommitSha(
              openFile.branchCompare?.mergeBase ?? openFile.branchCompare?.baseOid
            )
          : normalizeValidGitCommitSha(openFile.branchCompare?.headOid)
      return sha ? { kind: 'commit', commitSha: sha } : null
    }
    case 'staged':
      if (requireVerifiedHead && !headSha) {
        return null
      }
      if (side === 'original') {
        return headSha ? { kind: 'commit', commitSha: headSha } : null
      }
      return { kind: 'index', headSha }
    case 'combined-uncommitted':
      if (requireVerifiedHead && !headSha) {
        return null
      }
      if (openFile.combinedAreaFilter === 'staged') {
        if (combinedSectionArea !== 'staged') {
          return null
        }
        if (side === 'original') {
          return headSha ? { kind: 'commit', commitSha: headSha } : null
        }
        return { kind: 'index', headSha }
      }
      if (openFile.combinedAreaFilter === 'unstaged') {
        if (combinedSectionArea !== 'unstaged') {
          return null
        }
        return side === 'original' ? { kind: 'index', headSha } : { kind: 'working-tree', headSha }
      }
      // Mixed or unfiltered combined-uncommitted tabs need an explicit per-section viewTarget (T4.1).
      return null
    case 'combined-all':
      // Combined-all mixes branch, staged, and unstaged sections; fail closed without explicit viewTarget.
      return null
    case 'unstaged':
    case undefined:
      if (requireVerifiedHead && !headSha) {
        return null
      }
      return side === 'original' ? { kind: 'index', headSha } : { kind: 'working-tree', headSha }
  }
}

/** Derive the Spec §4.2 4-state `InlineChatViewTarget` when a caller omits an explicit target. */
export function deriveInlineChatViewTarget(
  state: InlineChatViewTargetState,
  worktreeId: string,
  hostId: ExecutionHostId,
  knownWorktree: { readonly repoId?: string; readonly head?: string } | undefined,
  openFile: OpenFile | null,
  side: 'original' | 'modified' | undefined,
  combinedSectionArea?: GitStagingArea | null,
  fileRepoHeadSha?: string
): InlineChatViewTarget | null {
  const isFolder = isNonGitFolderWorkspace(state, worktreeId, knownWorktree)
  const soleOwner = !isFolder && isSoleOwnerWorktreeForHost(state, worktreeId, hostId)
  const headSha = isFolder
    ? null
    : (normalizeValidGitCommitSha(fileRepoHeadSha) ??
      resolveKnownHeadSha(state, worktreeId, soleOwner, knownWorktree))
  const requireVerifiedHead = !isFolder && !soleOwner

  if (openFile?.mode === 'diff') {
    return deriveDiffViewTarget(
      openFile,
      side ?? 'modified',
      headSha,
      requireVerifiedHead,
      combinedSectionArea
    )
  }
  if (requireVerifiedHead && !headSha) {
    return null
  }
  if (side !== undefined) {
    if (!openFile) {
      return null
    }
    // ChangesModeView opens on an `edit` tab: left side is HEAD commit, right side is live file.
    if (side === 'original') {
      return headSha ? { kind: 'commit', commitSha: headSha } : null
    }
    return isFolder ? { kind: 'folder' } : { kind: 'working-tree', headSha }
  }
  return isFolder ? { kind: 'folder' } : { kind: 'working-tree', headSha }
}

export function deriveCombinedSectionTarget(
  state: InlineChatViewTargetState &
    WorktreeOperationRouteState &
    Pick<AppState, 'getKnownWorktreeById'>,
  file: OpenFile,
  side: 'original' | 'modified',
  area?: GitStagingArea,
  fileRepoHeadSha?: string
): InlineChatViewTarget | null {
  const { worktreeId, diffSource, combinedAreaFilter } = file
  const host = resolveVerifiedInlineChatHostId(state, worktreeId, file)
  if (!host || !diffSource?.startsWith('combined-') || file.mode !== 'diff') {
    return null
  }
  if (
    diffSource === 'combined-uncommitted' &&
    (!area ||
      (combinedAreaFilter &&
        combinedAreaFilter !== area &&
        !(combinedAreaFilter === 'unstaged' && area === 'untracked')))
  ) {
    return null
  }
  const source =
    diffSource === 'combined-all' || diffSource === 'combined-uncommitted'
      ? area === 'untracked'
        ? 'unstaged'
        : (area ?? 'branch')
      : diffSource
  return deriveInlineChatViewTarget(
    state,
    worktreeId,
    host,
    state.getKnownWorktreeById(worktreeId, host),
    { ...file, diffSource: source },
    side,
    area,
    fileRepoHeadSha
  )
}
