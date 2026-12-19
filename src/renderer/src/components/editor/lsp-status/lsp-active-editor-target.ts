import {
  isAbsoluteLspHostPath,
  normalizeEffectiveLspLanguageId,
  resolveLspHostRouteForResource
} from '@/lib/editor/lsp/document-sync/lsp-resource-route-resolution'
import { joinPath } from '@/lib/path'
import { resolveWorkspaceDirectory } from '@/lib/workspace/paths/workspace-directory'
import type { LspSessionScopeFilter } from '@/runtime/lsp/lsp-runtime-client'
import { isLspPathInsideOrEqual } from '@/runtime/lsp/lsp-session-state-store'
import type { HostRoute } from '@/runtime/rpc/targets/runtime-client-target'
import { toRuntimeWorktreeSelector } from '@/runtime/rpc/targets/runtime-worktree-selector'
import type { AppState } from '@/store/types'
import {
  selectDetectedWorktreesByRepo,
  selectFolderWorkspaces,
  selectWorktreesByRepo
} from '@/store/workspaces/catalog/workspace-record-fields'
import { detectLanguage } from '../../../../../shared/editor-language/editor-language-detect'
import type { HostAuthority } from '../../../../../shared/execution-host/host-authority'
import type {
  LspRestartSessionParams,
  LspSessionStatusSnapshot
} from '../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { parseWorkspaceKey } from '../../../../../shared/workspace/identity/workspace-scope'
import {
  collectFloatingWorkspaceMemoInputs,
  hasLspFileExtension,
  isFloatingWorkspaceEditorFocused,
  isNonSourceRichPreviewActive,
  resolveActiveStatusEditorFile
} from './lsp-editor-surface-eligibility'

const COMBINED_DIFF_SOURCES = new Set<string>([
  'combined-all',
  'combined-uncommitted',
  'combined-branch',
  'combined-commit'
])

export type ActiveLspEditorTargetState = Pick<
  AppState,
  'activeTabType' | 'activeFileId' | 'openFiles'
> &
  Partial<AppState>

export type ActiveLspEditorTargetPrimitives = {
  worktreeId: string
  filePath: string
  workspaceRootFilter: string | null
  languageId: string | undefined
  needsOpenDocLanguageLookup: boolean
  isCombinedDiff: boolean
  isExternalDefinition: boolean
  routeTargetKind: 'local' | 'environment'
  routeEnvironmentId: string | null
  routeAt: HostAuthority['at']
}

export type ActiveLspEditorTarget = {
  worktreeId: string
  filePath: string
  workspaceRootFilter: string | null
  languageId: string | undefined
  needsOpenDocLanguageLookup: boolean
  isCombinedDiff: boolean
  route: HostRoute
  scope: LspSessionScopeFilter
}

function computeActiveLspEditorTarget(
  state: ActiveLspEditorTargetState,
  floatingFocused: boolean
): ActiveLspEditorTargetPrimitives | null {
  const activeSelection = resolveActiveStatusEditorFile(state, floatingFocused)
  if (!activeSelection) {
    return null
  }
  const { tabType, file: activeFile } = activeSelection
  const resolvedRoute = resolveLspHostRouteForResource({ state, openFile: activeFile })
  if (!resolvedRoute) {
    return null
  }

  const isCombinedDiff =
    tabType === 'combined-diff' ||
    (activeFile.mode === 'diff' && COMBINED_DIFF_SOURCES.has(activeFile.diffSource ?? ''))
  let languageId: string | undefined
  let needsOpenDocLanguageLookup = false
  if (!isCombinedDiff) {
    const explicitLang = activeFile.language?.trim()
    const pathToDetect =
      activeFile.mode === 'diff'
        ? activeFile.relativePath || activeFile.filePath
        : activeFile.filePath
    const draftContent =
      activeFile.mode === 'edit' &&
      (!explicitLang || explicitLang === 'plaintext') &&
      !hasLspFileExtension(pathToDetect)
        ? state.editorDrafts?.[activeFile.id]
        : undefined
    const rawDetected =
      explicitLang && explicitLang !== 'plaintext'
        ? explicitLang
        : detectLanguage(pathToDetect, draftContent)
    if (isNonSourceRichPreviewActive(state, activeFile, rawDetected)) {
      return null
    }
    const effective = normalizeEffectiveLspLanguageId(pathToDetect, rawDetected)
    if (effective) {
      languageId = effective
    } else if (activeFile.mode === 'edit' && !hasLspFileExtension(pathToDetect)) {
      needsOpenDocLanguageLookup = true
    } else {
      languageId = 'plaintext'
    }
  }

  const workspaceDir = activeFile.worktreeId
    ? resolveWorkspaceDirectory(
        {
          projectGroups: state.projectGroups ?? [],
          repos: state.repos ?? [],
          worktreesByRepo: selectWorktreesByRepo(state) ?? {},
          detectedWorktreesByRepo: selectDetectedWorktreesByRepo(state),
          folderWorkspaces: selectFolderWorkspaces(state) ?? [],
          floatingWorkspacePath: state.floatingWorkspacePath ?? null
        },
        activeFile.worktreeId,
        resolvedRoute.clientHostId
      )
    : null
  const resolvedFilePath =
    !isAbsoluteLspHostPath(activeFile.filePath) && workspaceDir
      ? joinPath(workspaceDir, activeFile.filePath)
      : activeFile.filePath
  const isExternalDefinition =
    !isCombinedDiff &&
    (Boolean(activeFile.lspExternalDefinitionToken) ||
      Boolean(workspaceDir && !isLspPathInsideOrEqual(resolvedFilePath, workspaceDir)))
  const workspaceRootFilter = isCombinedDiff
    ? resolvedFilePath
    : isExternalDefinition
      ? workspaceDir
      : null

  return {
    worktreeId: activeFile.worktreeId,
    filePath: resolvedFilePath,
    workspaceRootFilter,
    languageId,
    needsOpenDocLanguageLookup,
    isCombinedDiff,
    isExternalDefinition,
    routeTargetKind: resolvedRoute.routeTargetKind,
    routeEnvironmentId: resolvedRoute.routeEnvironmentId,
    routeAt: resolvedRoute.routeAt
  }
}

let lastMemoInputs: readonly unknown[] | null = null
let lastMemoResult: ActiveLspEditorTargetPrimitives | null = null

function sameTargetPrimitives(
  left: ActiveLspEditorTargetPrimitives | null,
  right: ActiveLspEditorTargetPrimitives | null
): boolean {
  if (left === right) {
    return true
  }
  if (!left || !right) {
    return false
  }
  return (
    left.worktreeId === right.worktreeId &&
    left.filePath === right.filePath &&
    left.workspaceRootFilter === right.workspaceRootFilter &&
    left.languageId === right.languageId &&
    left.needsOpenDocLanguageLookup === right.needsOpenDocLanguageLookup &&
    left.isCombinedDiff === right.isCombinedDiff &&
    left.isExternalDefinition === right.isExternalDefinition &&
    left.routeTargetKind === right.routeTargetKind &&
    left.routeEnvironmentId === right.routeEnvironmentId &&
    left.routeAt === right.routeAt
  )
}

export function selectActiveLspEditorTarget(
  state: ActiveLspEditorTargetState,
  floatingTerminalOpen = false,
  forceFloatingFocus = false
): ActiveLspEditorTargetPrimitives | null {
  const floatingFocused =
    (floatingTerminalOpen && forceFloatingFocus) ||
    isFloatingWorkspaceEditorFocused(state, floatingTerminalOpen)
  const leafFile = resolveActiveStatusEditorFile(state, floatingFocused)?.file
  const extensionlessDraft =
    leafFile &&
    leafFile.mode === 'edit' &&
    (!leafFile.language || leafFile.language === 'plaintext') &&
    !hasLspFileExtension(leafFile.filePath)
      ? state.editorDrafts?.[leafFile.id]
      : undefined
  const nextInputs: readonly unknown[] = [
    floatingFocused,
    state.activeTabType,
    state.activeFileId,
    state.openFiles,
    state.activeWorktreeId,
    state.activeWorkspaceExecutionHostId,
    state.repos,
    selectWorktreesByRepo(state),
    selectDetectedWorktreesByRepo(state),
    selectFolderWorkspaces(state),
    state.projectGroups,
    state.floatingWorkspacePath,
    state.runtimeEnvironments,
    state.restoredRuntimeHostIdByWorkspaceSessionKey,
    state.runtimeEnvironmentCatalogHydrated,
    state.removedRuntimeEnvironmentIds,
    ...collectFloatingWorkspaceMemoInputs(state, floatingFocused),
    leafFile ? state.markdownViewMode?.[leafFile.id] : undefined,
    state.settings?.markdownDefaultViewMode,
    leafFile ? state.editorViewMode?.[leafFile.id] : undefined,
    extensionlessDraft
  ]
  if (
    lastMemoInputs &&
    lastMemoInputs.length === nextInputs.length &&
    nextInputs.every((value, idx) => Object.is(value, lastMemoInputs![idx]))
  ) {
    return lastMemoResult
  }
  const result = computeActiveLspEditorTarget(state, floatingFocused)
  lastMemoInputs = nextInputs
  if (sameTargetPrimitives(lastMemoResult, result)) {
    return lastMemoResult
  }
  lastMemoResult = result
  return result
}

export function buildLspTargetFromPrimitives(
  primitives: ActiveLspEditorTargetPrimitives,
  openDocLanguageId?: string
): ActiveLspEditorTarget {
  const route: HostRoute =
    primitives.routeTargetKind === 'environment' && primitives.routeEnvironmentId
      ? {
          target: { kind: 'environment', environmentId: primitives.routeEnvironmentId },
          at: primitives.routeAt
        }
      : {
          target: { kind: 'local' },
          at: primitives.routeAt
        }
  const effectiveLanguageId =
    primitives.languageId ??
    (primitives.needsOpenDocLanguageLookup ? (openDocLanguageId ?? 'plaintext') : undefined)
  const skipProjectRootContainment =
    primitives.isExternalDefinition || primitives.workspaceRootFilter !== null
  const scope: LspSessionScopeFilter = primitives.isCombinedDiff
    ? { route }
    : {
        route,
        filePath: primitives.filePath,
        ...(skipProjectRootContainment ? { skipProjectRootContainment: true } : {}),
        ...(effectiveLanguageId ? { languageId: effectiveLanguageId } : {})
      }
  return {
    worktreeId: primitives.worktreeId,
    filePath: primitives.filePath,
    workspaceRootFilter: primitives.workspaceRootFilter,
    languageId: effectiveLanguageId,
    needsOpenDocLanguageLookup: primitives.needsOpenDocLanguageLookup,
    isCombinedDiff: primitives.isCombinedDiff,
    route,
    scope
  }
}

export function filterLspSessionsForTarget(
  sessions: readonly LspSessionStatusSnapshot[],
  target: ActiveLspEditorTarget | null
): readonly LspSessionStatusSnapshot[] {
  if (!target) {
    return []
  }
  const rootFilter = target.workspaceRootFilter
  return sessions.filter((session) => {
    if (session.state === 'stopped') {
      return false
    }
    if (!rootFilter) {
      return true
    }
    return (
      isLspPathInsideOrEqual(session.projectRoot, rootFilter) ||
      isLspPathInsideOrEqual(rootFilter, session.projectRoot)
    )
  })
}

export function buildRestartSessionScope(
  worktreeId: string,
  projectRoot: string
): Pick<LspRestartSessionParams, 'worktree' | 'folderPath'> {
  const scope = parseWorkspaceKey(worktreeId)
  if (scope?.type !== 'folder' && !worktreeId.startsWith('github-pr:')) {
    return { worktree: toRuntimeWorktreeSelector(worktreeId) }
  }
  return { folderPath: projectRoot }
}
