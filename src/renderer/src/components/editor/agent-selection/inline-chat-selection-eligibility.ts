import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type { GitStagingArea } from '../../../../../shared/git/status/git-status-types'
import { validateInlineChatRelativePath } from '../../../../../shared/inline-chat/inline-chat-path-validation'
import type {
  InlineChatCapabilities,
  InlineChatViewTarget
} from '../../../../../shared/inline-chat/inline-chat-types'
import { isEphemeralSetupTerminalWorktreeId } from '../../../../../shared/workspace-setup/ephemeral-setup-terminal-worktree-id'
import { isWorktreeRetiredByRemoval } from '../../../../../shared/worktree/removal/removal-visibility'
import type { WorktreeOperationRouteState } from '@/lib/workspace/ownership/worktree-operation-route'
import {
  normalizeInlineChatWorktreeSelector,
  resolveInlineChatCanonicalHostId
} from '@/runtime/inline-chat/inline-chat-rpc-target'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import {
  buildInlineChatFileResolutionKey,
  type InlineChatSectionOwner
} from '@/store/slices/inline-chat/inline-chat-store-keys'
import type { InlineChatSurfaceKind } from '@/store/slices/inline-chat/inline-chat-store-types'
import type { AppState } from '@/store/types'
import { resolveEffectiveDirtySource } from './inline-chat-effective-dirty-source'
import {
  isBinaryPreviewPathForInlineChat,
  isOpenFileEligibleForInlineChat
} from './inline-chat-open-file-policy'
import {
  canonicalHostIdForKnownWorktree,
  isSyntheticWorktreeIdForPr,
  normalizeWorktreePathForComparison,
  parseExplicitWorktreeSelector,
  resolveInlineChatHostAndOpenFile,
  resolveVerifiedInlineChatHostId
} from './inline-chat-selection-host-verification'
import {
  deriveInlineChatViewTarget,
  resolveStatusRenameOldPaths,
  isValidInlineChatViewTarget,
  type InlineChatViewTargetState
} from './inline-chat-view-target-derivation'

export { isOpenFileEligibleForInlineChat, resolveVerifiedInlineChatHostId }

export type InlineChatSelectionContext = {
  readonly fileRepoHeadSha?: string
  readonly section?: InlineChatSectionOwner
  readonly fileId?: string | null
  readonly sourceFileId?: string | null
  readonly openFile?: OpenFile | null
  readonly viewTarget?: InlineChatViewTarget | null
  readonly surfaceKind?: InlineChatSurfaceKind
  readonly resolutionKey?: string | null
  readonly baselineText?: string | null
  readonly liveText?: string | null
  readonly isDirty?: boolean
  readonly combinedSectionArea?: GitStagingArea | null
  readonly worktreePath?: string | null
  readonly worktreeSelector?: string | null
  readonly runtimeEnvironmentId?: string | null
  readonly disabled?: boolean
}

export type InlineChatEligibilityStoreState = WorktreeOperationRouteState &
  InlineChatViewTargetState &
  Pick<
    AppState,
    | 'openFiles'
    | 'activeFileId'
    | 'getKnownWorktreeById'
    | 'inlineChatCapabilitiesByHost'
    | 'inlineChatFileResolutions'
  > &
  Partial<Pick<AppState, 'editorDrafts' | 'editorBufferIdOf' | 'editorBufferViews'>>

export type ResolveInlineChatEligibilityInput = {
  readonly state: InlineChatEligibilityStoreState
  readonly relativePath: string
  readonly worktreeId: string | null | undefined
  readonly side?: 'original' | 'modified'
  readonly defaultSurfaceKind?: InlineChatSurfaceKind
  readonly context?: InlineChatSelectionContext | null
}

export type ResolvedInlineChatSelectionEligibility = {
  readonly section?: InlineChatSectionOwner
  readonly hostId: ExecutionHostId
  readonly worktree: string
  readonly worktreeId: string
  readonly worktreePath: string
  readonly fileId: string | null
  readonly openFile: OpenFile | null
  readonly filePath: string
  readonly viewTarget: InlineChatViewTarget
  readonly resolutionKey: string | null
  readonly surfaceKind: InlineChatSurfaceKind
  readonly isDiffOriginalSide: boolean
  readonly isDirty: boolean
  readonly dirtySourceFileId: string | null
  readonly baselineText: string | null | undefined
  readonly liveText: string | undefined
  readonly capabilities: InlineChatCapabilities | undefined
}

function resolveInlineChatResolutionKey(
  state: InlineChatEligibilityStoreState,
  args: {
    readonly hostId: ExecutionHostId
    readonly worktree: string
    readonly filePath: string
    readonly viewTarget: InlineChatViewTarget
    readonly workingTreeOldPath?: string
    readonly explicitResolutionKey: string | null | undefined
  }
): string | null {
  if (args.explicitResolutionKey !== undefined) {
    return args.explicitResolutionKey
  }
  const defaultKey = buildInlineChatFileResolutionKey(args)
  if (Object.hasOwn(state.inlineChatFileResolutions, defaultKey)) {
    return defaultKey
  }
  const includeOtherKey = buildInlineChatFileResolutionKey({
    ...args,
    includeNonAncestorUnanchored: true
  })
  return Object.hasOwn(state.inlineChatFileResolutions, includeOtherKey)
    ? includeOtherKey
    : defaultKey
}

/**
 * Enforce Spec §1 & §7.1 view/host guards and resolve canonical host, worktree, viewTarget,
 * and effective dirty-source context. Always fails closed (returns `null`) on unsupported,
 * ambiguous, conflicting, stale, or unverified owners.
 */
export function resolveInlineChatSelectionEligibility(
  input: ResolveInlineChatEligibilityInput
): ResolvedInlineChatSelectionEligibility | null {
  const { state, side, defaultSurfaceKind, context } = input
  if (context?.disabled === true) {
    return null
  }
  const pathValidation = validateInlineChatRelativePath(input.relativePath)
  if (!pathValidation.ok || isBinaryPreviewPathForInlineChat(pathValidation.path)) {
    return null
  }
  let filePath = pathValidation.path

  // Require valid source identity before any openFiles lookup (never wildcard null/empty).
  const rawInputWorktreeId = input.worktreeId?.trim() || null
  const rawContextOpenFileWorktreeId = context?.openFile?.worktreeId?.trim() || null
  if (
    rawInputWorktreeId &&
    rawContextOpenFileWorktreeId &&
    rawInputWorktreeId !== rawContextOpenFileWorktreeId
  ) {
    return null
  }
  const sourceWorktreeId = rawInputWorktreeId ?? rawContextOpenFileWorktreeId
  if (!sourceWorktreeId || isEphemeralSetupTerminalWorktreeId(sourceWorktreeId)) {
    return null
  }

  const parsedSelector = parseExplicitWorktreeSelector(context?.worktreeSelector)
  if (parsedSelector.kind === 'invalid') {
    return null
  }

  const isGithubPr = sourceWorktreeId.startsWith('github-pr:')
  const explicitWorktreePath = context?.worktreePath?.trim() || null
  const explicitViewTarget = context?.viewTarget ?? null
  if (isGithubPr) {
    if (
      context?.fileId != null ||
      context?.openFile != null ||
      explicitViewTarget?.kind !== 'commit' ||
      !isValidInlineChatViewTarget(explicitViewTarget) ||
      parsedSelector.kind !== 'valid' ||
      isSyntheticWorktreeIdForPr(parsedSelector.worktreeId)
    ) {
      return null
    }
  } else if (parsedSelector.kind === 'valid' && parsedSelector.worktreeId !== sourceWorktreeId) {
    return null
  }

  if (typeof context?.runtimeEnvironmentId === 'string') {
    const trimmedEnv = context.runtimeEnvironmentId.trim()
    if (
      trimmedEnv.length === 0 ||
      !resolveInlineChatCanonicalHostId({ kind: 'environment', environmentId: trimmedEnv })
    ) {
      return null
    }
  }

  const hostLookupWorktreeId =
    isGithubPr && parsedSelector.kind === 'valid' ? parsedSelector.worktreeId : sourceWorktreeId
  const resolvedOwner = resolveInlineChatHostAndOpenFile({
    state,
    isGithubPr,
    sourceWorktreeId,
    hostLookupWorktreeId,
    filePath,
    side,
    requestedSurfaceKind: context?.surfaceKind ?? defaultSurfaceKind,
    runtimeEnvironmentId: context?.runtimeEnvironmentId,
    explicitOpenFile: context?.openFile,
    explicitFileId: context?.fileId
  })
  if (!resolvedOwner) {
    return null
  }
  const { hostId, openFile } = resolvedOwner

  const capabilities = state.inlineChatCapabilitiesByHost[hostId]
  if (capabilities?.supported === false) {
    return null
  }

  const knownWorktree = state.getKnownWorktreeById(hostLookupWorktreeId, hostId)
  if (!knownWorktree || isWorktreeRetiredByRemoval(knownWorktree)) {
    return null
  }
  if (canonicalHostIdForKnownWorktree(knownWorktree) !== hostId) {
    return null
  }
  const knownWorktreePath = knownWorktree.path?.trim() || null
  if (!knownWorktreePath) {
    return null
  }
  if (
    explicitWorktreePath &&
    normalizeWorktreePathForComparison(explicitWorktreePath) !==
      normalizeWorktreePathForComparison(knownWorktreePath)
  ) {
    return null
  }
  if (isGithubPr && !explicitWorktreePath) {
    return null
  }

  const viewTarget = explicitViewTarget
    ? isValidInlineChatViewTarget(explicitViewTarget)
      ? explicitViewTarget
      : null
    : deriveInlineChatViewTarget(
        state,
        hostLookupWorktreeId,
        hostId,
        knownWorktree,
        openFile,
        side,
        context?.combinedSectionArea,
        context?.fileRepoHeadSha
      )
  if (!viewTarget) {
    return null
  }

  const worktree = normalizeInlineChatWorktreeSelector(hostLookupWorktreeId)
  const surfaceKind: InlineChatSurfaceKind =
    context?.surfaceKind ??
    defaultSurfaceKind ??
    (side === 'original'
      ? 'monaco-diff-original'
      : side === 'modified'
        ? 'monaco-diff-modified'
        : 'monaco-file')
  const isDiffOriginalSide = surfaceKind === 'monaco-diff-original' || side === 'original'
  let workingTreeOldPath: string | undefined
  if (side && openFile && !openFile.diffSource?.startsWith('combined-')) {
    const paths = resolveStatusRenameOldPaths(state, hostLookupWorktreeId, hostId, filePath)
    if (side === 'original' && openFile.mode === 'edit' && viewTarget.kind === 'commit') {
      filePath = paths.workingTreeOldPath ?? filePath
    } else if (viewTarget.kind === 'working-tree') {
      workingTreeOldPath = paths.workingTreeOldPath ?? undefined
    } else if (viewTarget.kind === 'index') {
      workingTreeOldPath = paths.stagedOldPath ?? undefined
    }
  }
  const resolutionKey = resolveInlineChatResolutionKey(state, {
    hostId,
    worktree,
    filePath,
    viewTarget,
    workingTreeOldPath,
    explicitResolutionKey: context?.resolutionKey
  })
  const dirtySource = resolveEffectiveDirtySource({
    state,
    openFile,
    context,
    viewTarget,
    isDiffOriginalSide,
    hostId
  })

  return {
    hostId,
    worktree,
    worktreeId: hostLookupWorktreeId,
    section: context?.section,
    worktreePath: knownWorktreePath,
    fileId: openFile?.id ?? null,
    openFile,
    filePath,
    viewTarget,
    resolutionKey,
    surfaceKind,
    isDiffOriginalSide,
    isDirty: dirtySource.isDirty,
    dirtySourceFileId: dirtySource.dirtySourceFileId,
    baselineText: context?.baselineText,
    liveText: dirtySource.liveText,
    capabilities
  }
}
