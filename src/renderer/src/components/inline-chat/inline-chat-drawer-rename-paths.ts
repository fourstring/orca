import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import type { GitStagingArea, GitStatusEntry } from '../../../../shared/git/status/git-status-types'
import { validateInlineChatRelativePath } from '../../../../shared/inline-chat/inline-chat-path-validation'
import type { InlineChatViewTarget } from '../../../../shared/inline-chat/inline-chat-types'
import {
  resolveInlineChatSelectionEligibility,
  type InlineChatEligibilityStoreState,
  type ResolvedInlineChatSelectionEligibility
} from '@/components/editor/agent-selection/inline-chat-selection-eligibility'
import {
  buildInlineChatFileResolutionKey,
  normalizeInlineChatFileKeyPath
} from '@/store/slices/inline-chat/inline-chat-store-keys'
import type {
  InlineChatSurfaceKind,
  ResolveInlineChatFileInput
} from '@/store/slices/inline-chat/inline-chat-store-types'
import { resolveStatusRenameOldPaths } from '@/components/editor/agent-selection/inline-chat-view-target-derivation'
import type { OpenFile } from '@/store/slices/editor/types/open-file'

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

  const validatedBranchOldPath = validateDistinctOldPath(activeFile.branchOldPath, filePath)
  const statusOldPaths = resolveStatusRenameOldPaths(
    state,
    worktreeId,
    hostId,
    filePath,
    gitStatusEntries
  )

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

export type ResolvedMonacoInlineChatTarget = {
  readonly eligible: ResolvedInlineChatSelectionEligibility
  readonly request: ResolveInlineChatFileInput
  readonly defaultKey: string
  readonly includeOtherKey: string
}

export type MonacoInlineChatTargetInput = {
  readonly fileRepoHeadSha?: string
  readonly section?: ResolvedInlineChatSelectionEligibility['section']
  readonly relativePath: string
  readonly worktreeId?: string | null
  readonly fileId?: string | null
  readonly side?: 'original' | 'modified'
  readonly surfaceKind?: InlineChatSurfaceKind
  readonly isChangesMode?: boolean
  readonly combinedSectionArea?: GitStagingArea | null
  readonly runtimeEnvironmentId?: string | null
  readonly viewTarget?: InlineChatViewTarget | null
  readonly workingTreeOldPath?: string | null
  readonly worktreePath?: string | null
  readonly worktreeSelector?: string | null
  readonly baselineText?: string | null
  readonly liveText?: string | null
}

export function resolveMonacoInlineChatTarget(
  state: InlineChatEligibilityStoreState,
  openFile: OpenFile | null,
  gitStatusEntries: readonly GitStatusEntry[] | undefined,
  input: MonacoInlineChatTargetInput
): ResolvedMonacoInlineChatTarget | null {
  const eligible = resolveInlineChatSelectionEligibility({
    state,
    relativePath: input.relativePath,
    worktreeId: input.worktreeId,
    side: input.side,
    defaultSurfaceKind: input.surfaceKind,
    context: {
      fileId: input.fileId ?? null,
      fileRepoHeadSha: input.fileRepoHeadSha,
      section: input.section,
      openFile,
      viewTarget: input.viewTarget,
      surfaceKind: input.surfaceKind,
      combinedSectionArea: input.combinedSectionArea,
      baselineText: input.baselineText,
      liveText: input.liveText,
      worktreePath: input.worktreePath,
      worktreeSelector: input.worktreeSelector,
      runtimeEnvironmentId: input.runtimeEnvironmentId
    }
  })
  if (!eligible) {
    return null
  }
  const resolvedOpenFile = openFile ?? eligible.openFile
  const effectiveIsChangesMode =
    input.isChangesMode ?? (resolvedOpenFile?.mode === 'edit' && input.side !== undefined)
  let effectiveFilePath = normalizeInlineChatFileKeyPath(input.relativePath)
  const renamePaths = resolvedOpenFile
    ? resolveEditorPanelInlineChatRenamePaths({
        state,
        activeFile: resolvedOpenFile,
        gitStatusEntries,
        hostId: eligible.hostId,
        worktreeId: eligible.worktreeId,
        filePath: effectiveFilePath,
        primaryViewTarget: eligible.viewTarget,
        isChangesMode: effectiveIsChangesMode
      })
    : null
  if (input.side === 'original' && renamePaths?.originalFilePath) {
    effectiveFilePath = normalizeInlineChatFileKeyPath(renamePaths.originalFilePath)
  }
  const indexSection =
    eligible.viewTarget.kind === 'index' && resolvedOpenFile?.diffSource?.startsWith('combined-')
  const effectiveOldPath = validateDistinctOldPath(
    input.workingTreeOldPath !== undefined
      ? input.workingTreeOldPath
      : input.side === 'original' || indexSection
        ? renamePaths?.originalWorkingTreeOldPath
        : renamePaths?.workingTreeOldPath,
    effectiveFilePath
  )
  const request: ResolveInlineChatFileInput = {
    hostId: eligible.hostId,
    worktree: eligible.worktree,
    filePath: effectiveFilePath,
    viewTarget: eligible.viewTarget,
    ...(effectiveOldPath ? { workingTreeOldPath: effectiveOldPath } : {}),
    includeNonAncestorUnanchored: false
  }
  const defaultKey = buildInlineChatFileResolutionKey(request)
  const includeOtherKey = buildInlineChatFileResolutionKey({
    ...request,
    includeNonAncestorUnanchored: true
  })
  const adjustedResolutionKey = Object.hasOwn(state.inlineChatFileResolutions, defaultKey)
    ? defaultKey
    : Object.hasOwn(state.inlineChatFileResolutions, includeOtherKey)
      ? includeOtherKey
      : defaultKey
  const adjustedEligible =
    effectiveFilePath !== eligible.filePath || adjustedResolutionKey !== eligible.resolutionKey
      ? { ...eligible, filePath: effectiveFilePath, resolutionKey: adjustedResolutionKey }
      : eligible
  return {
    eligible: adjustedEligible,
    request,
    defaultKey,
    includeOtherKey
  }
}

export function buildInlineChatViewTargetFromParts(
  kind: InlineChatViewTarget['kind'],
  sha: string | null
): InlineChatViewTarget {
  if (kind === 'commit') {
    return { kind: 'commit', commitSha: sha ?? '' }
  }
  if (kind === 'index') {
    return { kind: 'index', headSha: sha }
  }
  return kind === 'working-tree' ? { kind: 'working-tree', headSha: sha } : { kind: 'folder' }
}
