import { useMemo } from 'react'
import type { AppState } from '@/store/types'
import { selectWorktreesByRepo } from '@/store/workspaces/catalog/workspace-record-fields'
import { filePathToLspUri } from '../../../../../../shared/lsp/uri-mapping/lsp-document-uri-codec'
import { parseWorkspaceKey } from '../../../../../../shared/workspace/identity/workspace-scope'
import { joinPath } from '@/lib/path'
import { resolveWorkspaceDirectory } from '@/lib/workspace/paths/workspace-directory'
import { toRuntimeWorktreeSelector } from '@/runtime/rpc/targets/runtime-worktree-selector'
import type { WorkspaceResource } from '@/lib/workspace/ownership/workspace-copy-owner'
import type { LspModelContext } from '../monaco-bridge/lsp-model-context-store'
import {
  isAbsoluteLspHostPath,
  normalizeEffectiveLspLanguageId,
  resolveGitHubPrLspRoute,
  resolveLspHostRouteForResource
} from './lsp-resource-route-resolution'

export type LspResourceOwnerHint = {
  worktreeId?: string
  runtimeEnvironmentId?: string | null
  externalSshTargetId?: string | null
  capturedEnvironmentId?: string | null
  capturedHostId?: string | null
  capturedPairingRevision?: number
}

export function toLspResourceOwnerHint(
  noteSource?: WorkspaceResource
): LspResourceOwnerHint | null {
  if (!noteSource || typeof noteSource !== 'object') {
    return null
  }
  const gen =
    'operationProvenance' in noteSource && noteSource.operationProvenance
      ? noteSource.operationProvenance.generation
      : undefined
  return {
    worktreeId:
      'worktreeId' in noteSource && typeof noteSource.worktreeId === 'string'
        ? noteSource.worktreeId
        : undefined,
    runtimeEnvironmentId:
      'runtimeEnvironmentId' in noteSource &&
      (typeof noteSource.runtimeEnvironmentId === 'string' ||
        noteSource.runtimeEnvironmentId === null)
        ? noteSource.runtimeEnvironmentId
        : undefined,
    externalSshTargetId:
      'externalSshTargetId' in noteSource &&
      (typeof noteSource.externalSshTargetId === 'string' ||
        noteSource.externalSshTargetId === null)
        ? noteSource.externalSshTargetId
        : undefined,
    capturedEnvironmentId: gen ? gen.route.runtimeEnvironmentId : undefined,
    capturedPairingRevision: gen?.runtimePairingRevision,
    capturedHostId: gen ? (gen.authority?.at ?? gen.route.executionHostId) : undefined
  }
}

/** Stabilizes `noteSource` to primitive owner fields so `isDirty` / reload-nonce updates never churn LSP attachments. */
export function useStableLspResourceOwnerHint(
  noteSource?: WorkspaceResource
): LspResourceOwnerHint | null {
  const hint = toLspResourceOwnerHint(noteSource)
  const hasHint = hint !== null
  const worktreeId = hint?.worktreeId
  const runtimeEnvironmentId = hint?.runtimeEnvironmentId
  const externalSshTargetId = hint?.externalSshTargetId
  const capturedEnvironmentId = hint?.capturedEnvironmentId
  const capturedHostId = hint?.capturedHostId
  const capturedPairingRevision = hint?.capturedPairingRevision

  return useMemo(() => {
    if (!hasHint) {
      return null
    }
    return {
      worktreeId,
      runtimeEnvironmentId,
      externalSshTargetId,
      capturedEnvironmentId,
      capturedPairingRevision,
      capturedHostId
    }
  }, [
    hasHint,
    worktreeId,
    runtimeEnvironmentId,
    externalSshTargetId,
    capturedEnvironmentId,
    capturedPairingRevision,
    capturedHostId
  ])
}

export type LspWorkspaceFileScopeInput = {
  filePath: string
  languageId: string
  worktreeId?: string
  workspaceRootPath?: string
  fileId?: string
  requireEditMode?: boolean
  resourceOwner?: LspResourceOwnerHint | null
}

export const lspScopeKeys = [
  'settings',
  'repos',
  'worktreesByRepo',
  'detectedWorktreesByRepo',
  'folderWorkspaces',
  'floatingWorkspacePath',
  'projectGroups',
  'restoredRuntimeHostIdByWorkspaceSessionKey',
  'runtimeEnvironments',
  'runtimeEnvironmentCatalogHydrated',
  'removedRuntimeEnvironmentIds'
] as const

type ScopeState = Pick<AppState, (typeof lspScopeKeys)[number]>

function resolveGitHubPrWorkspaceScope(
  state: ScopeState,
  prWorktreeKey: string,
  workspaceRootPath: string | undefined,
  resolveAbsolute: (root: string) => string | null,
  languageId: string
): LspModelContext | null {
  if (!workspaceRootPath) {
    return null
  }
  const prRoute = resolveGitHubPrLspRoute(state, prWorktreeKey, workspaceRootPath)
  if (!prRoute) {
    return null
  }
  const resolvedPath = resolveAbsolute(workspaceRootPath)
  if (!resolvedPath) {
    return null
  }
  const repoWorktrees = selectWorktreesByRepo(state)?.[prRoute.repoId] ?? []
  const matchedWorktree =
    repoWorktrees.find((wt) => wt.path === workspaceRootPath) ??
    (workspaceRootPath === prRoute.repoPath
      ? repoWorktrees.find((wt) => wt.isMainWorktree)
      : undefined)
  return {
    route: prRoute.resolved.route,
    ...(matchedWorktree
      ? {
          worktree: toRuntimeWorktreeSelector(matchedWorktree.id),
          worktreeId: matchedWorktree.id
        }
      : { folderPath: workspaceRootPath }),
    filePath: resolvedPath,
    languageId,
    documentUri: filePathToLspUri(resolvedPath)
  }
}

export function resolveLspWorkspaceFileScope(
  params: LspWorkspaceFileScopeInput,
  state: ScopeState,
  openFile?: AppState['openFiles'][number]
): LspModelContext | null {
  const { filePath, worktreeId, workspaceRootPath, fileId, requireEditMode } = params
  const effectiveLanguageId = filePath
    ? normalizeEffectiveLspLanguageId(filePath, params.languageId)
    : null
  if (!filePath || !effectiveLanguageId) {
    return null
  }
  if (
    openFile?.isUntitled ||
    (requireEditMode &&
      (!fileId || openFile?.mode !== 'edit' || openFile.lspExternalDefinitionToken))
  ) {
    return null
  }

  const resolveAbsolute = (rootFallback: string | null | undefined): string | null => {
    if (isAbsoluteLspHostPath(filePath)) {
      return filePath
    }
    return rootFallback ? joinPath(rootFallback, filePath) : null
  }

  const effectiveWorktreeId = openFile?.worktreeId ?? params.resourceOwner?.worktreeId ?? worktreeId
  if (
    !effectiveWorktreeId &&
    params.resourceOwner?.externalSshTargetId &&
    !params.resourceOwner.capturedHostId
  ) {
    return null
  }
  if (effectiveWorktreeId?.startsWith('github-pr:')) {
    return resolveGitHubPrWorkspaceScope(
      state,
      effectiveWorktreeId,
      workspaceRootPath,
      resolveAbsolute,
      effectiveLanguageId
    )
  }

  const explicitOwner =
    !openFile && params.resourceOwner?.capturedHostId !== undefined
      ? {
          environmentId: params.resourceOwner.capturedEnvironmentId ?? null,
          hostId: params.resourceOwner.capturedHostId ?? null
        }
      : !effectiveWorktreeId && params.resourceOwner?.runtimeEnvironmentId
        ? { environmentId: params.resourceOwner.runtimeEnvironmentId, hostId: null }
        : null
  const ownerInputFile =
    openFile ??
    (effectiveWorktreeId && !explicitOwner
      ? {
          worktreeId: effectiveWorktreeId,
          runtimeEnvironmentId: params.resourceOwner?.runtimeEnvironmentId,
          externalSshTargetId: params.resourceOwner?.externalSshTargetId ?? undefined
        }
      : undefined)
  const resolvedRoute = resolveLspHostRouteForResource({
    state,
    worktreeId: effectiveWorktreeId,
    workspaceRootPath,
    openFile: ownerInputFile,
    explicitOwner
  })
  if (!resolvedRoute) {
    return null
  }
  const { route, clientHostId } = resolvedRoute

  if (!effectiveWorktreeId) {
    if (!workspaceRootPath) {
      return null
    }
    const resolvedPath = resolveAbsolute(workspaceRootPath)
    return resolvedPath
      ? {
          route,
          folderPath: workspaceRootPath,
          ...(openFile?.id ? { fileId: openFile.id } : {}),
          filePath: resolvedPath,
          languageId: effectiveLanguageId,
          documentUri: filePathToLspUri(resolvedPath)
        }
      : null
  }

  const workspaceScope = parseWorkspaceKey(effectiveWorktreeId)
  if (workspaceScope?.type === 'folder') {
    const folderPath =
      resolveWorkspaceDirectory(state, effectiveWorktreeId, clientHostId) ?? workspaceRootPath
    const resolvedPath = resolveAbsolute(folderPath)
    return folderPath && resolvedPath
      ? {
          route,
          worktreeId: effectiveWorktreeId,
          folderPath,
          ...(openFile?.id ? { fileId: openFile.id } : {}),
          filePath: resolvedPath,
          languageId: effectiveLanguageId,
          documentUri: filePathToLspUri(resolvedPath)
        }
      : null
  }

  const worktreeDir =
    workspaceRootPath ?? resolveWorkspaceDirectory(state, effectiveWorktreeId, clientHostId)
  const resolvedPath = resolveAbsolute(worktreeDir)
  return resolvedPath
    ? {
        route,
        worktree: toRuntimeWorktreeSelector(effectiveWorktreeId),
        worktreeId: effectiveWorktreeId,
        ...(openFile?.id ? { fileId: openFile.id } : {}),
        filePath: resolvedPath,
        languageId: effectiveLanguageId,
        documentUri: filePathToLspUri(resolvedPath)
      }
    : null
}
