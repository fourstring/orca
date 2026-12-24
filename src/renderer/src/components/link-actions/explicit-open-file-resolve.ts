import { translate } from '@/i18n/i18n'
import type { Translate } from '@/i18n/use-translate'
import { isSshWorkspaceGrantRefusal } from '@/runtime/files/grants/runtime-terminal-artifact-grant'
import { refuseStoppedWslHostFile } from '@/runtime/files/reads/runtime-file-wsl-host-open'
import { runtimeTargetEnvironmentId } from '@/runtime/rpc/targets/runtime-client-target'
import { useAppStore } from '@/store/index'
import { getConnectionExecutionHostId } from '../../../../shared/execution-host/execution-host'
import { detectLanguage } from '../../../../shared/editor-language/editor-language-detect'
import {
  isPathOutsideAllowedDirectoriesError,
  isUncHostAccessCancelledError
} from '../../../../shared/file-access/local-file-access'
import type { ExplicitOpenFileResource } from '../../../../shared/window-ownership/window-open-file'
import { HostFileRefusal } from '@/components/terminal-pane/host-files/host-file-refusal'
import { resolveLinkedFileEditorTarget } from '@/components/terminal-pane/host-files/terminal-file-editor-target'
import {
  getTerminalFileContext,
  mapTerminalFilePath,
  terminalLinkWslDistro
} from '@/components/terminal-pane/host-files/terminal-file-path-mapping'
import {
  isHostWorkspaceRoot,
  type HostWorkspaceFile
} from '@/components/terminal-pane/host-files/terminal-host-workspace-file'
import {
  reportTerminalFileOpenError,
  resolveOrStatTerminalFile,
  statConfinedFile,
  type ResolvedTerminalOpenState
} from '@/components/terminal-pane/links/files/terminal-file-open-deps'
import {
  resolveKnownWorktreeRootPathLink,
  terminalFileSourceHost
} from '@/components/terminal-pane/links/files/terminal-worktree-path-link'
import {
  displayForExplicitOpenWorkspace,
  refuseExplicitOpen,
  type ExplicitOpenFileLinkSource,
  type ResolveOutcome
} from './explicit-open-file-direct'

export {
  displayForExplicitOpenWorkspace,
  refuseExplicitOpen,
  type ExplicitOpenFileLinkSource,
  type ExplicitOpenFileMenuTargets,
  type ExplicitOpenResolveRefusalCode,
  type ResolveOutcome,
  type ResolvedExplicitOpenFile
} from './explicit-open-file-direct'

const refuse = refuseExplicitOpen

/** Resolve link target without activating any workspace or mutating layout. */
export async function resolveExplicitOpenFileLink(
  source: ExplicitOpenFileLinkSource,
  isCurrent: () => boolean,
  reportErrors: boolean,
  t: Translate = translate
): Promise<ResolveOutcome> {
  const { filePath, line, column, deps } = source
  const mappedInitial = mapTerminalFilePath(
    filePath,
    deps.worktreePath,
    terminalLinkWslDistro(deps.wslDistro, deps.runtimeEnvironmentId)
  )
  const initialContext = getTerminalFileContext(
    deps.worktreeId,
    deps.worktreePath,
    deps.runtimeEnvironmentId
  )
  if (!initialContext.sourceHostResolved) {
    return refuse('unresolved_host', t)
  }
  const sourceHostId =
    terminalFileSourceHost(useAppStore.getState(), initialContext) ??
    getConnectionExecutionHostId(initialContext.connectionId)
  const sourceRuntimeOwnerId = runtimeTargetEnvironmentId(initialContext.target)
  if (
    !deps.confineTo &&
    resolveKnownWorktreeRootPathLink(mappedInitial, useAppStore.getState(), initialContext)
  ) {
    return refuse('directory', t)
  }
  if (refuseStoppedWslHostFile(initialContext, mappedInitial, reportErrors)) {
    return { ok: false }
  }
  let worktreeId = deps.worktreeId
  let worktreePath = deps.worktreePath
  let mappedFilePath = mappedInitial
  let fileContext = initialContext
  let hostWorkspaceFile: HostWorkspaceFile | null = null
  let hostGrant: ResolvedTerminalOpenState['hostGrant'] = null
  let clientLocal = false
  let statResult: { isDirectory: boolean; escapesWorktree: boolean }
  if (deps.confineTo) {
    const confined = await statConfinedFile(deps.confineTo, mappedInitial, isCurrent, deps)
    if (!confined) {
      return { ok: false }
    }
    statResult = confined
  } else {
    try {
      const resolved = await resolveOrStatTerminalFile(
        initialContext,
        worktreeId,
        worktreePath,
        mappedInitial,
        { ...deps, hostFileOnly: true, preferWorkspaceOwner: true },
        false,
        isCurrent
      )
      if (!resolved || !isCurrent()) {
        return { ok: false }
      }
      ;({
        worktreeId,
        worktreePath,
        mappedFilePath,
        fileContext,
        hostWorkspaceFile,
        hostGrant,
        clientLocal,
        statResult
      } = resolved)
    } catch (error) {
      if (!isCurrent() || isUncHostAccessCancelledError(error)) {
        return { ok: false }
      }
      if (
        error instanceof HostFileRefusal &&
        /\bis a folder outside every workspace\b/.test(error.message)
      ) {
        return refuse('directory', t)
      }
      if (
        error instanceof HostFileRefusal ||
        isSshWorkspaceGrantRefusal(error) ||
        isPathOutsideAllowedDirectoriesError(error)
      ) {
        return refuse('host_refused', t)
      }
      if (reportErrors) {
        reportTerminalFileOpenError(error, isCurrent, deps, initialContext, mappedInitial)
      }
      return { ok: false }
    }
  }
  if (!isCurrent()) {
    return { ok: false }
  }
  if (statResult.isDirectory || isHostWorkspaceRoot(hostWorkspaceFile)) {
    return refuse('directory', t)
  }
  if (clientLocal) {
    return refuse('client_local', t)
  }
  if (hostGrant !== null) {
    return refuse('source_grant_only', t)
  }
  const editorTarget = resolveLinkedFileEditorTarget({
    filePath: mappedFilePath,
    worktreeId,
    worktreePath,
    fileContext,
    sourceRuntimeOwnerId,
    hostExecutionHostId: hostWorkspaceFile?.executionHostId,
    granted: false,
    escapesWorktree: statResult.escapesWorktree
  })
  if (!editorTarget.worktreeId || editorTarget.executionHostId !== sourceHostId) {
    return refuse('host_mismatch', t)
  }
  const originDisplay = displayForExplicitOpenWorkspace(sourceHostId, deps.worktreeId)
  const targetDisplay = displayForExplicitOpenWorkspace(
    editorTarget.executionHostId,
    editorTarget.worktreeId,
    deps.worktreeId
  )
  if (!originDisplay || !targetDisplay) {
    return refuse('host_unavailable', t)
  }
  const sshTarget =
    editorTarget.relativePath === mappedFilePath &&
    fileContext.target.kind === 'local' &&
    fileContext.connectionId
      ? fileContext.connectionId
      : undefined
  const resource: ExplicitOpenFileResource = {
    filePath: mappedFilePath,
    relativePath: editorTarget.relativePath,
    language: detectLanguage(mappedFilePath),
    ...(deps.runtimeEnvironmentId ? { runtimeEnvironmentId: deps.runtimeEnvironmentId } : {}),
    ...(sshTarget ? { externalSshTargetId: sshTarget } : {})
  }
  const position =
    line !== null && Number.isInteger(line) && line >= 1
      ? {
          line,
          column: column !== null && Number.isInteger(column) && column >= 1 ? column : 1
        }
      : undefined
  return {
    ok: true,
    resolved: {
      origin: {
        display: originDisplay,
        ...(deps.sourceTabId ? { sourceTabId: deps.sourceTabId } : {})
      },
      display: targetDisplay,
      file: resource,
      ...(position ? { position } : {})
    }
  }
}
