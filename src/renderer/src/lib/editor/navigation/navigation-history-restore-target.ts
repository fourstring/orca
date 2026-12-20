import { detectLanguage } from '../../../../../shared/editor-language/editor-language-detect'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import { lineRevealNeedsSourceView } from '@/components/editor/view-mode/markdown-preview-controls'
import { getRuntimeEnvironmentRevision } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import type { HostRoute } from '@/runtime/rpc/targets/runtime-client-target'
import type { AppState } from '@/store/types'
import { getLspExternalDefinitionAllowanceCache } from '../lsp/monaco-bridge/lsp-model-context-store'
import { lookupExternalDefinitionAllowance } from '../lsp/workbench/lsp-target-file-locator'
import { areSameFilePaths } from './definition-candidate-ranking'
import type { EditorNavigationLocation } from './navigation-history'

export type NavigationExternalContextInput = {
  fileId?: string
  worktreeId: string
  filePath: string
  relativePath?: string
  mode?: 'edit' | 'diff'
  diffSide?: 'original' | 'modified'
  externalSource?: 'lsp-definition'
}

type PendingRestoreScope = { worktreeId: string; filePath: string }

let pendingRestoreTimer: number | null = null
let pendingRestoreScope: PendingRestoreScope | null = null

export function clearPendingNavigationRestore(scope?: PendingRestoreScope | null): void {
  if (scope !== undefined && pendingRestoreScope !== scope) {
    return
  }
  pendingRestoreScope = null
  if (pendingRestoreTimer !== null) {
    window.clearTimeout(pendingRestoreTimer)
    pendingRestoreTimer = null
  }
}

export function beginCrossFileRestore(worktreeId: string, filePath: string): PendingRestoreScope {
  clearPendingNavigationRestore()
  const scope = (pendingRestoreScope = { worktreeId, filePath })
  // Safety expiry in case the target editor was already mounted and no reveal callback fired.
  pendingRestoreTimer = window.setTimeout(() => clearPendingNavigationRestore(scope), 500)
  return scope
}

export function isPendingRestoreFor(worktreeId: string, filePath: string): boolean {
  return (
    pendingRestoreScope !== null &&
    pendingRestoreScope.worktreeId === worktreeId &&
    areSameFilePaths(pendingRestoreScope.filePath, filePath)
  )
}

export function isPendingRestoreInWorktree(worktreeId: string): boolean {
  return pendingRestoreScope?.worktreeId === worktreeId
}

function isExternalLspOpenFile(
  file: Pick<AppState['openFiles'][number], 'readOnly' | 'lspExternalDefinitionToken'> | undefined
): boolean {
  return Boolean(file && file.readOnly === true && file.lspExternalDefinitionToken)
}

export function resolveContextExternalSource(
  state: AppState,
  context: NavigationExternalContextInput,
  runtimeEnvironmentId: string | null
): 'lsp-definition' | undefined {
  if (context.externalSource) {
    return context.externalSource
  }
  if (context.fileId) {
    const exact = state.openFiles?.find((file) => file.id === context.fileId)
    return isExternalLspOpenFile(exact) ? 'lsp-definition' : undefined
  }
  const samePathEditTabs = (state.openFiles ?? []).filter(
    (file) =>
      file.mode === 'edit' &&
      file.worktreeId === context.worktreeId &&
      (file.runtimeEnvironmentId ?? null) === runtimeEnvironmentId &&
      areSameFilePaths(file.filePath, context.filePath)
  )
  // Never misclassify an ordinary writable tab as external-definition when both views exist.
  if (samePathEditTabs.some((file) => !isExternalLspOpenFile(file))) {
    return undefined
  }
  return samePathEditTabs.some((file) => isExternalLspOpenFile(file)) ? 'lsp-definition' : undefined
}

export function resolveExternalLspHistoryToken(
  state: AppState,
  location: EditorNavigationLocation
): string | null {
  if (
    location.runtimeEnvironmentId !== null &&
    location.runtimePairingRevision !== undefined &&
    getRuntimeEnvironmentRevision(location.runtimeEnvironmentId) !== location.runtimePairingRevision
  ) {
    return null
  }
  const existing = state.openFiles?.find(
    (file) =>
      file.mode === 'edit' &&
      file.worktreeId === location.worktreeId &&
      (file.runtimeEnvironmentId ?? null) === location.runtimeEnvironmentId &&
      areSameFilePaths(file.filePath, location.filePath) &&
      isExternalLspOpenFile(file)
  )
  if (existing?.lspExternalDefinitionToken) {
    return existing.lspExternalDefinitionToken
  }
  const routeAt = location.executionHostId ?? LOCAL_EXECUTION_HOST_ID
  const route: HostRoute =
    location.runtimeEnvironmentId !== null
      ? {
          target: { kind: 'environment', environmentId: location.runtimeEnvironmentId },
          at: routeAt
        }
      : {
          target: { kind: 'local' },
          at: routeAt
        }
  return (
    lookupExternalDefinitionAllowance(
      getLspExternalDefinitionAllowanceCache(),
      route,
      location.filePath
    )?.token ?? null
  )
}

export function buildNavigationLocation(params: {
  context: {
    worktreeId: string
    filePath: string
    relativePath: string
    mode?: 'edit' | 'diff'
    diffSide?: 'original' | 'modified'
  }
  runtimeEnvironmentId: string | null
  line: number
  column: number
  externalSource?: 'lsp-definition'
  executionHostId?: HostRoute['at']
  runtimePairingRevision?: number
}): EditorNavigationLocation {
  const {
    context,
    runtimeEnvironmentId,
    line,
    column,
    externalSource,
    executionHostId,
    runtimePairingRevision
  } = params
  return {
    worktreeId: context.worktreeId,
    filePath: context.filePath,
    relativePath: context.relativePath,
    runtimeEnvironmentId,
    line,
    column,
    mode: context.mode ?? 'edit',
    diffSide: context.diffSide,
    ...(externalSource ? { externalSource } : {}),
    ...(executionHostId ? { executionHostId } : {}),
    ...(runtimePairingRevision !== undefined ? { runtimePairingRevision } : {})
  }
}

export function restoreCrossFileNavigationTarget(
  state: AppState,
  target: EditorNavigationLocation,
  getLatestState: () => AppState = () => state
): boolean {
  if (target.mode === 'diff') {
    const openDiff = state.openFiles.find(
      (file) =>
        file.worktreeId === target.worktreeId &&
        areSameFilePaths(file.filePath, target.filePath) &&
        file.mode === 'diff'
    )
    if (openDiff) {
      clearPendingNavigationRestore()
      state.setActiveFile(openDiff.id, target.worktreeId)
      return true
    }
  }

  const externalToken =
    target.externalSource === 'lsp-definition'
      ? resolveExternalLspHistoryToken(state, target)
      : null
  if (target.externalSource === 'lsp-definition' && !externalToken) {
    return false
  }

  const { filePath, relativePath, worktreeId, runtimeEnvironmentId, line, column } = target
  const restoreScope = beginCrossFileRestore(worktreeId, filePath)
  const language = detectLanguage(relativePath)
  const opened = state.openFile(
    {
      filePath,
      relativePath,
      worktreeId,
      runtimeEnvironmentId,
      language,
      mode: 'edit',
      ...(externalToken ? { readOnly: true, lspExternalDefinitionToken: externalToken } : {})
    },
    {
      focusEditor: true,
      suppressActiveRuntimeFallback: runtimeEnvironmentId === null,
      requireSelectionForResult: true
    }
  )
  const clearRestore = () => clearPendingNavigationRestore(restoreScope)
  const reveal = (fileId: string | undefined): void => {
    if (!fileId) {
      return clearRestore()
    }
    const latestState = getLatestState()
    const openedFile = latestState.openFiles?.find((entry) => entry.id === fileId)
    const openedIsExternal = isExternalLspOpenFile(openedFile)
    if (target.externalSource === 'lsp-definition') {
      if (!openedIsExternal) {
        return clearRestore()
      }
    } else if (openedIsExternal) {
      return clearRestore()
    }
    if (lineRevealNeedsSourceView(filePath, language)) {
      latestState.setMarkdownViewMode(fileId, 'source')
    }
    latestState.setPendingEditorReveal({
      fileId,
      filePath,
      line,
      column,
      matchLength: 0,
      lfPosition: true,
      onApplied: clearRestore
    })
  }
  void (typeof opened === 'string' ? reveal(opened) : opened.then(reveal))
  return true
}
