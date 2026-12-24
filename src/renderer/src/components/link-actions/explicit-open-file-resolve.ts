import { translate } from '@/i18n/i18n'
import type { Translate } from '@/i18n/use-translate'
import { isSshWorkspaceGrantRefusal } from '@/runtime/files/grants/runtime-terminal-artifact-grant'
import { refuseStoppedWslHostFile } from '@/runtime/files/reads/runtime-file-wsl-host-open'
import { runtimeTargetEnvironmentId } from '@/runtime/rpc/targets/runtime-client-target'
import { serverLayoutApplyRoute } from '@/runtime/workspace-layout/server/server-layout-apply-routes'
import { useAppStore } from '@/store/index'
import {
  getConnectionExecutionHostId,
  parseExecutionHostId,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import { detectLanguage } from '../../../../shared/editor-language/editor-language-detect'
import {
  isPathOutsideAllowedDirectoriesError,
  isUncHostAccessCancelledError
} from '../../../../shared/file-access/local-file-access'
import type {
  ExplicitOpenFileOrigin,
  ExplicitOpenFilePosition,
  ExplicitOpenFileResource,
  ExplicitOpenWindowCandidate
} from '../../../../shared/window-ownership/window-open-file'
import type { WindowRequest } from '../../../../shared/window-ownership/window-request'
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
import type { TerminalFileLinkActionDeps } from '@/components/terminal-pane/links/files/terminal-file-link-actions'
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

export type ExplicitOpenFileLinkSource = {
  readonly filePath: string
  readonly line: number | null
  readonly column: number | null
  readonly deps: TerminalFileLinkActionDeps
}

export type ResolvedExplicitOpenFile = {
  readonly origin: ExplicitOpenFileOrigin
  readonly display: WindowRequest['display']
  readonly file: ExplicitOpenFileResource
  readonly position?: ExplicitOpenFilePosition
}

export type ExplicitOpenFileMenuTargets = {
  readonly resolved: ResolvedExplicitOpenFile
  readonly windows: readonly ExplicitOpenWindowCandidate[]
  readonly hasMultipleLiveWindows: boolean
  readonly canOpenNewWindow: boolean
}

function displayForWorkspace(
  hostId: ExecutionHostId,
  workspaceKey: string,
  fallbackWorkspaceKey?: string
): WindowRequest['display'] | null {
  const parsed = parseExecutionHostId(hostId)
  if (!parsed) {
    return null
  }
  if (parsed.kind !== 'runtime') {
    return { hostId, workspaceKey }
  }
  const server =
    serverLayoutApplyRoute(parsed.environmentId, workspaceKey)?.editorServer ??
    (fallbackWorkspaceKey
      ? serverLayoutApplyRoute(parsed.environmentId, fallbackWorkspaceKey)?.editorServer
      : undefined)
  if (!server) {
    return null
  }
  return {
    hostId,
    workspaceKey,
    server: {
      pairingRevision: server.pairingRevision,
      runtimeId: server.runtimeId,
      ...(server.epoch !== undefined ? { epoch: server.epoch } : {})
    }
  }
}

export type ExplicitOpenResolveRefusalCode = keyof typeof REFUSAL_COPY

export type ResolveOutcome =
  | { readonly ok: true; readonly resolved: ResolvedExplicitOpenFile }
  | {
      readonly ok: false
      readonly refusalCode?: ExplicitOpenResolveRefusalCode
      readonly message?: string
    }

const refuse = (code: ExplicitOpenResolveRefusalCode, t: Translate): ResolveOutcome => {
  const [key, fallback] = REFUSAL_COPY[code]
  return { ok: false, refusalCode: code, message: t(key, fallback) }
}

const REFUSAL_COPY = {
  directory: [
    'linkActions.openInWindow.folderUnsupported',
    'Folders cannot open in an editor window.'
  ],
  unresolved_host: [
    'linkActions.openInWindow.unresolvedHost',
    'Could not determine workspace host.'
  ],
  client_local: [
    'linkActions.openInWindow.clientLocalUnsupported',
    'This path is not available on the target workspace host.'
  ],
  source_grant_only: [
    'linkActions.openInWindow.sourceGrantOnly',
    'This file can only be opened directly from its source terminal.'
  ],
  host_refused: [
    'linkActions.openInWindow.hostRefused',
    'This file is not available on the target workspace host.'
  ],
  host_mismatch: [
    'linkActions.openInWindow.hostMismatch',
    'This file does not belong to the current workspace host.'
  ],
  host_unavailable: [
    'linkActions.openInWindow.hostUnavailable',
    'The target workspace host is not ready.'
  ]
} satisfies Record<string, readonly [string, string]>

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
  const originDisplay = displayForWorkspace(sourceHostId, deps.worktreeId)
  const targetDisplay = displayForWorkspace(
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
