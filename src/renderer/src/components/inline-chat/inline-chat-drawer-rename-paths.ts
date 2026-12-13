import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import type { GitStatusEntry } from '../../../../shared/git/status/git-status-types'
import { validateInlineChatRelativePath } from '../../../../shared/inline-chat/inline-chat-path-validation'
import type { InlineChatViewTarget } from '../../../../shared/inline-chat/inline-chat-types'
import type { InlineChatEligibilityStoreState } from '@/components/editor/agent-selection/inline-chat-selection-eligibility'
import { canonicalHostIdForKnownWorktree } from '@/components/editor/agent-selection/inline-chat-selection-host-verification'
import {
  findIndexedDetectedWorktrees,
  findIndexedWorktrees,
  resolveIndexedWorktreeOwner
} from '@/lib/workspace/ownership/worktree-runtime-owner-index'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import {
  selectDetectedWorktreesByRepo,
  selectWorktreesByRepo
} from '@/store/workspaces/catalog/workspace-record-fields'

export type ResolvedEditorPanelInlineChatRenamePaths = {
  readonly originalFilePath: string | null
  readonly workingTreeOldPath: string | null
  readonly originalWorkingTreeOldPath: string | null
}

function validateDistinctOldPath(
  candidate: string | null | undefined,
  currentPath: string
): string | null {
  if (!candidate) {
    return null
  }
  const validated = validateInlineChatRelativePath(candidate)
  if (!validated.ok || validated.path === currentPath) {
    return null
  }
  return validated.path
}

function isSoleOwnerWorktreeForHost(
  state: InlineChatEligibilityStoreState,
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

function resolveStatusRenameOldPaths(
  entries: readonly GitStatusEntry[] | undefined,
  currentPath: string
): { readonly stagedOldPath: string | null; readonly workingTreeOldPath: string | null } {
  if (!entries || entries.length === 0) {
    return { stagedOldPath: null, workingTreeOldPath: null }
  }
  let stagedOldPath: string | null = null
  let unstagedOldPath: string | null = null
  for (const entry of entries) {
    if (entry.path !== currentPath || entry.status !== 'renamed' || !entry.oldPath) {
      continue
    }
    const valid = validateDistinctOldPath(entry.oldPath, currentPath)
    if (!valid) {
      continue
    }
    if (entry.area === 'staged' && stagedOldPath === null) {
      stagedOldPath = valid
    } else if (entry.area !== 'staged' && unstagedOldPath === null) {
      unstagedOldPath = valid
    }
  }
  return {
    stagedOldPath,
    workingTreeOldPath: unstagedOldPath ?? stagedOldPath
  }
}

export function resolveEditorPanelInlineChatRenamePaths(args: {
  readonly state: InlineChatEligibilityStoreState
  readonly activeFile: OpenFile
  readonly gitStatusEntries: readonly GitStatusEntry[] | undefined
  readonly hostId: ExecutionHostId
  readonly worktreeId: string
  readonly filePath: string
  readonly primaryViewTarget: InlineChatViewTarget
  readonly isChangesMode: boolean
}): ResolvedEditorPanelInlineChatRenamePaths {
  const {
    state,
    activeFile,
    gitStatusEntries,
    hostId,
    worktreeId,
    filePath,
    primaryViewTarget,
    isChangesMode
  } = args

  const soleOwner = isSoleOwnerWorktreeForHost(state, worktreeId, hostId)
  const validatedBranchOldPath = validateDistinctOldPath(activeFile.branchOldPath, filePath)
  const statusOldPaths = soleOwner
    ? resolveStatusRenameOldPaths(gitStatusEntries, filePath)
    : { stagedOldPath: null, workingTreeOldPath: null }

  if (activeFile.mode === 'diff') {
    if (activeFile.diffSource === 'commit' || activeFile.diffSource === 'branch') {
      return {
        workingTreeOldPath: null,
        originalWorkingTreeOldPath: null,
        originalFilePath: validatedBranchOldPath ?? filePath
      }
    }
    if (activeFile.diffSource === 'staged') {
      const stagedOld = validatedBranchOldPath ?? statusOldPaths.stagedOldPath
      return {
        workingTreeOldPath: stagedOld,
        originalWorkingTreeOldPath: null,
        originalFilePath: stagedOld ?? filePath
      }
    }
    return {
      workingTreeOldPath: statusOldPaths.workingTreeOldPath,
      originalWorkingTreeOldPath: statusOldPaths.stagedOldPath,
      originalFilePath: filePath
    }
  }

  if (isChangesMode) {
    return {
      workingTreeOldPath:
        primaryViewTarget.kind === 'working-tree' ? statusOldPaths.workingTreeOldPath : null,
      originalWorkingTreeOldPath: null,
      originalFilePath: statusOldPaths.workingTreeOldPath ?? filePath
    }
  }

  return {
    workingTreeOldPath:
      primaryViewTarget.kind === 'working-tree' ? statusOldPaths.workingTreeOldPath : null,
    originalWorkingTreeOldPath: null,
    originalFilePath: null
  }
}
