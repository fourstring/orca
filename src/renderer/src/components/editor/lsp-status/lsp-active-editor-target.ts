import { openFileById } from '@/components/editor/blame/git-blame-target'
import { captureEditorFileOperationProvenance } from '@/lib/editor/file-operations/editor-file-operation-provenance'
import type { LspSessionScopeFilter } from '@/runtime/lsp/lsp-runtime-client'
import { hostRouteForAuthority, type HostRoute } from '@/runtime/rpc/targets/runtime-client-target'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { AppState } from '@/store/types'
import { detectLanguage } from '../../../../../shared/editor-language/editor-language-detect'
import {
  LOCAL_EXECUTION_HOST_ID,
  parseExecutionHostId,
  toRuntimeExecutionHostId,
  toSshExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import type { HostAuthority } from '../../../../../shared/execution-host/host-authority'
import type {
  LspRestartSessionParams,
  LspSessionStatusSnapshot
} from '../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../../../shared/workspace/identity/floating-workspace-id'
import { parseWorkspaceKey } from '../../../../../shared/workspace/identity/workspace-scope'

const ACTIVE_EDITOR_TAB_TYPES = new Set<string>(['editor', 'diff', 'combined-diff'])
const COMBINED_DIFF_SOURCES = new Set<string>([
  'combined-all',
  'combined-uncommitted',
  'combined-branch',
  'combined-commit'
])

const WINDOWS_DRIVE_PREFIX = /^[A-Za-z]:(?:[/\\]|$)/
const WSL_UNC_PREFIX = /^(?:\\\\|\/\/)(?:wsl\.localhost|wsl\$)[/\\]([^/\\]+)(.*)$/i

export type ActiveLspEditorTargetPrimitives = {
  worktreeId: string
  filePath: string
  languageId: string | undefined
  isCombinedDiff: boolean
  executionHostId: string
  routeTargetKind: 'local' | 'environment'
  routeEnvironmentId: string | null
  routeAt: HostAuthority['at']
}

export type ActiveLspEditorTarget = {
  worktreeId: string
  filePath: string
  languageId: string | undefined
  isCombinedDiff: boolean
  route: HostRoute
  scope: LspSessionScopeFilter
}

function normalizeComparablePath(targetPath: string): string {
  const wsl = WSL_UNC_PREFIX.exec(targetPath)
  if (wsl) {
    const distro = wsl[1].toLowerCase()
    const rawTail = (wsl[2] || '/').replace(/\\/g, '/').replace(/\/+$/, '')
    const tail = /^\/mnt\/[a-zA-Z](?:\/|$)/.test(rawTail) ? rawTail.toLowerCase() : rawTail
    return `//wsl/${distro}${tail === '/' ? '' : tail}`
  }
  const slashed = targetPath.replace(/\\/g, '/')
  if (WINDOWS_DRIVE_PREFIX.test(slashed) || slashed.startsWith('//')) {
    const trimmed = slashed.length > 3 ? slashed.replace(/\/+$/, '') : slashed
    return trimmed.toLowerCase()
  }
  return slashed.length > 1 ? slashed.replace(/\/+$/, '') : slashed
}

function isPathInsideOrEqual(candidatePath: string, rootPath: string): boolean {
  const candidate = normalizeComparablePath(candidatePath)
  const root = normalizeComparablePath(rootPath)
  if (candidate === root) {
    return true
  }
  const prefix = root.endsWith('/') ? root : `${root}/`
  return candidate.startsWith(prefix)
}

function resolveRouteAt(executionHostId: string): HostAuthority['at'] {
  const parsed = parseExecutionHostId(executionHostId)
  return parsed?.kind === 'ssh' ? parsed.id : LOCAL_EXECUTION_HOST_ID
}

function resolveRoutePrimitives(
  state: AppState,
  file: OpenFile
): Pick<
  ActiveLspEditorTargetPrimitives,
  'executionHostId' | 'routeTargetKind' | 'routeEnvironmentId' | 'routeAt'
> {
  const existing = file.operationProvenance?.generation
  if (existing) {
    if (existing.authority) {
      const route = hostRouteForAuthority(existing.authority)
      return {
        executionHostId: existing.route.executionHostId ?? LOCAL_EXECUTION_HOST_ID,
        routeTargetKind: route.target.kind,
        routeEnvironmentId: route.target.kind === 'environment' ? route.target.environmentId : null,
        routeAt: route.at
      }
    }
    const envId = existing.route.runtimeEnvironmentId?.trim() || null
    const executionHostId = existing.route.executionHostId ?? LOCAL_EXECUTION_HOST_ID
    return {
      executionHostId,
      routeTargetKind: envId ? 'environment' : 'local',
      routeEnvironmentId: envId,
      routeAt: resolveRouteAt(executionHostId)
    }
  }

  try {
    const provenance = captureEditorFileOperationProvenance(
      state,
      file.worktreeId,
      file.runtimeEnvironmentId,
      file.runtimeEnvironmentId !== undefined,
      file.externalSshTargetId ? toSshExecutionHostId(file.externalSshTargetId) : undefined
    )
    const authority = provenance.generation.authority
    if (authority) {
      const route = hostRouteForAuthority(authority)
      return {
        executionHostId: provenance.generation.route.executionHostId ?? LOCAL_EXECUTION_HOST_ID,
        routeTargetKind: route.target.kind,
        routeEnvironmentId: route.target.kind === 'environment' ? route.target.environmentId : null,
        routeAt: route.at
      }
    }
    const envId = provenance.generation.route.runtimeEnvironmentId?.trim() || null
    const executionHostId = provenance.generation.route.executionHostId ?? LOCAL_EXECUTION_HOST_ID
    return {
      executionHostId,
      routeTargetKind: envId ? 'environment' : 'local',
      routeEnvironmentId: envId,
      routeAt: resolveRouteAt(executionHostId)
    }
  } catch {
    const envId = file.runtimeEnvironmentId?.trim() || null
    if (envId) {
      return {
        executionHostId: toRuntimeExecutionHostId(envId),
        routeTargetKind: 'environment',
        routeEnvironmentId: envId,
        routeAt: 'local'
      }
    }
    const sshId = file.externalSshTargetId?.trim()
    if (sshId) {
      const sshHostId = toSshExecutionHostId(sshId)
      return {
        executionHostId: sshHostId,
        routeTargetKind: 'local',
        routeEnvironmentId: null,
        routeAt: sshHostId
      }
    }
    return {
      executionHostId: LOCAL_EXECUTION_HOST_ID,
      routeTargetKind: 'local',
      routeEnvironmentId: null,
      routeAt: 'local'
    }
  }
}

export function selectActiveLspEditorTarget(
  state: AppState
): ActiveLspEditorTargetPrimitives | null {
  if (!ACTIVE_EDITOR_TAB_TYPES.has(state.activeTabType) || !state.activeFileId) {
    return null
  }
  const activeFile = openFileById(state.openFiles, state.activeFileId)
  if (
    !activeFile ||
    !activeFile.filePath ||
    (activeFile.mode !== 'edit' && activeFile.mode !== 'diff')
  ) {
    return null
  }
  const activeTabType: string = state.activeTabType
  const isCombinedDiff =
    activeTabType === 'combined-diff' ||
    (activeFile.mode === 'diff' && COMBINED_DIFF_SOURCES.has(activeFile.diffSource ?? ''))
  let languageId: string | undefined
  if (!isCombinedDiff) {
    const explicitLang = activeFile.language?.trim()
    const pathToDetect =
      activeFile.mode === 'diff'
        ? activeFile.relativePath || activeFile.filePath
        : activeFile.filePath
    languageId =
      explicitLang && explicitLang !== 'plaintext' ? explicitLang : detectLanguage(pathToDetect)
  }
  const routePrimitives = resolveRoutePrimitives(state, activeFile)
  return {
    worktreeId: activeFile.worktreeId,
    filePath: activeFile.filePath,
    languageId,
    isCombinedDiff,
    ...routePrimitives
  }
}

export function buildLspTargetFromPrimitives(
  primitives: ActiveLspEditorTargetPrimitives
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
  const scope: LspSessionScopeFilter = primitives.isCombinedDiff
    ? { route, executionHostId: primitives.executionHostId }
    : {
        route,
        executionHostId: primitives.executionHostId,
        filePath: primitives.filePath,
        ...(primitives.languageId ? { languageId: primitives.languageId } : {})
      }
  return {
    worktreeId: primitives.worktreeId,
    filePath: primitives.filePath,
    languageId: primitives.languageId,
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
  return sessions.filter((session) => {
    if (session.state === 'stopped') {
      return false
    }
    if (!target.isCombinedDiff) {
      return true
    }
    return (
      isPathInsideOrEqual(session.projectRoot, target.filePath) ||
      isPathInsideOrEqual(target.filePath, session.projectRoot)
    )
  })
}

export function buildRestartSessionScope(
  worktreeId: string,
  projectRoot: string
): Pick<LspRestartSessionParams, 'worktree' | 'folderPath'> {
  const scope = parseWorkspaceKey(worktreeId)
  if (scope?.type !== 'folder' && worktreeId !== FLOATING_TERMINAL_WORKTREE_ID) {
    return { worktree: worktreeId }
  }
  return { folderPath: projectRoot }
}
