import {
  LOCAL_EXECUTION_HOST_ID,
  toRuntimeExecutionHostId,
  type ExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import type { HostAuthority } from '../../../../../shared/execution-host/host-authority'
import { isFloatingWorkspaceId } from '../../../../../shared/workspace/identity/floating-workspace-worktree'
import { parseWorkspaceKey } from '../../../../../shared/workspace/identity/workspace-scope'
import { isEphemeralSetupTerminalWorktreeId } from '../../../../../shared/workspace-setup/ephemeral-setup-terminal-worktree-id'
import { focusFreeRouteStateOf } from '@/lib/editor/file-operations/editor-file-operation-provenance'
import { resolveOwner } from '@/lib/workspace/ownership/resolve-owner'
import {
  NO_RESOURCE_EVIDENCE,
  resolveSourceCopy,
  resolveSourceFolderHost,
  type WorkspaceResource
} from '@/lib/workspace/ownership/workspace-copy-owner'
import type { WorktreeOperationRouteState } from '@/lib/workspace/ownership/worktree-operation-route'
import { resolveInlineChatCanonicalHostId } from '@/runtime/inline-chat/inline-chat-rpc-target'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { InlineChatSurfaceKind } from '@/store/slices/inline-chat/inline-chat-store-types'
import { selectDetectedWorktreesByRepo } from '@/store/workspaces/catalog/workspace-record-fields'
import {
  isOpenFileEligibleForInlineChat,
  resolveMatchingOpenFileForInlineChat
} from './inline-chat-open-file-policy'

export type ParsedWorktreeSelector =
  | { readonly kind: 'omitted' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'valid'; readonly worktreeId: string }

export function parseExplicitWorktreeSelector(
  rawSelector: string | null | undefined
): ParsedWorktreeSelector {
  if (rawSelector === undefined || rawSelector === null) {
    return { kind: 'omitted' }
  }
  const trimmed = rawSelector.trim()
  if (trimmed.length === 0) {
    return { kind: 'invalid' }
  }
  if (trimmed.startsWith('id:')) {
    const inner = trimmed.slice(3).trim()
    if (inner.length === 0 || inner.startsWith('id:')) {
      return { kind: 'invalid' }
    }
    return { kind: 'valid', worktreeId: inner }
  }
  return { kind: 'valid', worktreeId: trimmed }
}

export function isSyntheticWorktreeIdForPr(worktreeId: string): boolean {
  return (
    worktreeId.startsWith('github-pr:') ||
    isEphemeralSetupTerminalWorktreeId(worktreeId) ||
    isFloatingWorkspaceId(worktreeId) ||
    parseWorkspaceKey(worktreeId)?.type === 'folder'
  )
}

export function normalizeWorktreePathForComparison(rawPath: string): string {
  const normalized = rawPath.trim().replaceAll('\\', '/')
  const withoutTrailingSlash =
    normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)
      ? normalized.replace(/\/+$/, '')
      : normalized
  return /^[A-Za-z]:\//.test(withoutTrailingSlash)
    ? withoutTrailingSlash.toLowerCase()
    : withoutTrailingSlash
}

function canonicalHostIdFromAuthority(authority: HostAuthority): ExecutionHostId | null {
  if (authority.at !== LOCAL_EXECUTION_HOST_ID) {
    return null
  }
  if (authority.endpoint.kind === 'self') {
    return LOCAL_EXECUTION_HOST_ID
  }
  return resolveInlineChatCanonicalHostId({
    kind: 'environment',
    environmentId: authority.endpoint.environmentId
  })
}

export function canonicalHostIdForKnownWorktree(worktree: {
  readonly hostId?: ExecutionHostId
  readonly runtimeOwnerEnvironmentId?: string
}): ExecutionHostId | null {
  const runtimeEnv = worktree.runtimeOwnerEnvironmentId?.trim()
  if (runtimeEnv) {
    return resolveInlineChatCanonicalHostId({ kind: 'environment', environmentId: runtimeEnv })
  }
  if (worktree.hostId) {
    return resolveInlineChatCanonicalHostId(worktree.hostId)
  }
  return LOCAL_EXECUTION_HOST_ID
}

/**
 * Resolve canonical execution host strictly from catalog ownership and resource evidence.
 * Never borrows active selection focus and never coerces unknown or synthetic worktrees to local.
 */
export function resolveVerifiedInlineChatHostId(
  state: WorktreeOperationRouteState,
  worktreeId: string,
  resource: WorkspaceResource = NO_RESOURCE_EVIDENCE
): ExecutionHostId | null {
  const trimmedWorktreeId = worktreeId.trim()
  if (trimmedWorktreeId.length === 0 || isEphemeralSetupTerminalWorktreeId(trimmedWorktreeId)) {
    return null
  }
  if (resource.externalSshTargetId?.trim()) {
    return null
  }
  if (typeof resource.runtimeEnvironmentId === 'string') {
    const trimmedEnv = resource.runtimeEnvironmentId.trim()
    if (
      trimmedEnv.length === 0 ||
      !resolveInlineChatCanonicalHostId({ kind: 'environment', environmentId: trimmedEnv })
    ) {
      return null
    }
  }

  if (isFloatingWorkspaceId(trimmedWorktreeId)) {
    if (typeof resource.runtimeEnvironmentId === 'string') {
      return null
    }
    return LOCAL_EXECUTION_HOST_ID
  }

  const ownerState = focusFreeRouteStateOf(state)
  const scope = parseWorkspaceKey(trimmedWorktreeId)
  if (scope?.type === 'folder') {
    const folderHost = resolveSourceFolderHost(
      ownerState,
      trimmedWorktreeId,
      scope.folderWorkspaceId,
      resource
    )
    if (folderHost.kind !== 'resolved') {
      return null
    }
    const owner = resolveOwner(ownerState, {
      workspaceId: trimmedWorktreeId,
      ...(folderHost.owner ? { hostId: folderHost.owner } : {})
    })
    return owner.kind === 'resolved' ? canonicalHostIdFromAuthority(owner.owner) : null
  }

  const copy = resolveSourceCopy(ownerState, trimmedWorktreeId, resource)
  if (copy.kind === 'resolved') {
    return canonicalHostIdFromAuthority(copy.owner)
  }
  if (copy.kind === 'ambiguous') {
    return null
  }

  // Fallback for detected-only worktrees (never coercing unknown IDs to local).
  const explicitHostId =
    typeof resource.runtimeEnvironmentId === 'string'
      ? toRuntimeExecutionHostId(resource.runtimeEnvironmentId.trim())
      : resource.runtimeEnvironmentId === null
        ? LOCAL_EXECUTION_HOST_ID
        : undefined
  if (explicitHostId && !selectDetectedWorktreesByRepo(state)) {
    return null
  }
  const owner = resolveOwner(ownerState, {
    workspaceId: trimmedWorktreeId,
    ...(explicitHostId ? { hostId: explicitHostId } : {})
  })
  return owner.kind === 'resolved' ? canonicalHostIdFromAuthority(owner.owner) : null
}

export function resolveInlineChatHostAndOpenFile(args: {
  readonly state: WorktreeOperationRouteState & { readonly openFiles: readonly OpenFile[] }
  readonly isGithubPr: boolean
  readonly sourceWorktreeId: string
  readonly hostLookupWorktreeId: string
  readonly filePath: string
  readonly side: 'original' | 'modified' | undefined
  readonly requestedSurfaceKind: InlineChatSurfaceKind | undefined
  readonly runtimeEnvironmentId?: string | null
  readonly explicitOpenFile?: OpenFile | null
  readonly explicitFileId?: string | null
}): { readonly hostId: ExecutionHostId; readonly openFile: OpenFile | null } | null {
  const {
    state,
    isGithubPr,
    sourceWorktreeId,
    hostLookupWorktreeId,
    filePath,
    side,
    requestedSurfaceKind,
    runtimeEnvironmentId,
    explicitOpenFile,
    explicitFileId
  } = args
  const hasExplicitOpenFileIdentity =
    (explicitOpenFile !== undefined && explicitOpenFile !== null) ||
    (explicitFileId !== undefined && explicitFileId !== null)

  if (!isGithubPr && hasExplicitOpenFileIdentity) {
    const openFileResult = resolveMatchingOpenFileForInlineChat({
      openFiles: state.openFiles,
      worktreeId: sourceWorktreeId,
      relativePath: filePath,
      side,
      defaultSurfaceKind: requestedSurfaceKind,
      runtimeEnvironmentId,
      explicitOpenFile,
      explicitFileId
    })
    if (
      openFileResult.kind !== 'matched' ||
      !isOpenFileEligibleForInlineChat(openFileResult.openFile)
    ) {
      return null
    }
    const openFile = openFileResult.openFile
    const effectiveResource: WorkspaceResource =
      runtimeEnvironmentId !== undefined ? { ...openFile, runtimeEnvironmentId } : openFile
    const hostId = resolveVerifiedInlineChatHostId(state, hostLookupWorktreeId, effectiveResource)
    return hostId ? { hostId, openFile } : null
  }

  const resource: WorkspaceResource =
    runtimeEnvironmentId !== undefined ? { runtimeEnvironmentId } : NO_RESOURCE_EVIDENCE
  const hostId = resolveVerifiedInlineChatHostId(state, hostLookupWorktreeId, resource)
  if (!hostId) {
    return null
  }
  if (isGithubPr) {
    return { hostId, openFile: null }
  }
  const openFileResult = resolveMatchingOpenFileForInlineChat({
    openFiles: state.openFiles,
    worktreeId: sourceWorktreeId,
    relativePath: filePath,
    side,
    defaultSurfaceKind: requestedSurfaceKind,
    runtimeEnvironmentId,
    matchesHost: (candidate) =>
      resolveVerifiedInlineChatHostId(state, candidate.worktreeId, {
        runtimeEnvironmentId: candidate.runtimeEnvironmentId,
        operationProvenance: candidate.operationProvenance
      }) === hostId
  })
  if (openFileResult.kind === 'rejected') {
    return null
  }
  const openFile = openFileResult.kind === 'matched' ? openFileResult.openFile : null
  if (openFile && !isOpenFileEligibleForInlineChat(openFile)) {
    return null
  }
  return { hostId, openFile }
}
