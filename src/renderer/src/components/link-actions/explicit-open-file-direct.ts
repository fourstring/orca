import { translate } from '@/i18n/i18n'
import type { Translate } from '@/i18n/use-translate'
import { refuseStoppedWslHostFile } from '@/runtime/files/reads/runtime-file-wsl-host-open'
import { serverLayoutApplyRoute } from '@/runtime/workspace-layout/server/server-layout-apply-routes'
import {
  parseExecutionHostId,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import type {
  ExplicitOpenFileOrigin,
  ExplicitOpenFilePosition,
  ExplicitOpenFileResource,
  ExplicitOpenWindowCandidate
} from '../../../../shared/window-ownership/window-open-file'
import type { WindowRequest } from '../../../../shared/window-ownership/window-request'
import type { TerminalFileLinkActionDeps } from '@/components/terminal-pane/links/files/terminal-file-link-actions'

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

export type ExplicitOpenResolveRefusalCode =
  | 'directory'
  | 'unresolved_host'
  | 'client_local'
  | 'source_grant_only'
  | 'host_refused'
  | 'host_mismatch'
  | 'host_unavailable'

export type ResolveOutcome =
  | { readonly ok: true; readonly resolved: ResolvedExplicitOpenFile }
  | {
      readonly ok: false
      readonly refusalCode?: ExplicitOpenResolveRefusalCode
      readonly message?: string
    }

export type ExplicitOpenFileDirectSource = {
  readonly kind: 'direct'
  readonly worktreeId: string
  readonly filePath: string
  readonly relativePath: string
  readonly language: string
  readonly executionHostId: ExecutionHostId
  readonly runtimeEnvironmentId?: string | null
  readonly externalSshTargetId?: string | null
  readonly readOnly?: true
  readonly position?: ExplicitOpenFilePosition
  /** Re-validates live ownership or stats symlinks on explicit click without probing on menu open. */
  readonly refineOnOpen?: (
    resolved: ResolvedExplicitOpenFile,
    isCurrent: () => boolean,
    t: Translate
  ) => Promise<ResolveOutcome>
}

export type ExplicitOpenFileSource = ExplicitOpenFileLinkSource | ExplicitOpenFileDirectSource

export function isDirectExplicitOpenFileSource(
  source: ExplicitOpenFileSource
): source is ExplicitOpenFileDirectSource {
  return 'kind' in source && source.kind === 'direct'
}

export function displayForExplicitOpenWorkspace(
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

function refusalMessage(code: ExplicitOpenResolveRefusalCode, t: Translate): string {
  switch (code) {
    case 'directory':
      return t(
        'linkActions.openInWindow.folderUnsupported',
        'Folders cannot open in an editor window.'
      )
    case 'unresolved_host':
      return t('linkActions.openInWindow.unresolvedHost', 'Could not determine workspace host.')
    case 'client_local':
      return t(
        'linkActions.openInWindow.clientLocalUnsupported',
        'This path is not available on the target workspace host.'
      )
    case 'source_grant_only':
      return t(
        'linkActions.openInWindow.sourceGrantOnly',
        'This file can only be opened directly from its source terminal.'
      )
    case 'host_refused':
      return t(
        'linkActions.openInWindow.hostRefused',
        'This file is not available on the target workspace host.'
      )
    case 'host_mismatch':
      return t(
        'linkActions.openInWindow.hostMismatch',
        'This file does not belong to the current workspace host.'
      )
    case 'host_unavailable':
      return t(
        'linkActions.openInWindow.hostUnavailable',
        'The target workspace host is not ready.'
      )
  }
}

export function refuseExplicitOpen(
  code: ExplicitOpenResolveRefusalCode,
  t: Translate
): ResolveOutcome {
  return { ok: false, refusalCode: code, message: refusalMessage(code, t) }
}

export function resolveExplicitOpenFileDirect(
  source: ExplicitOpenFileDirectSource,
  reportErrors: boolean,
  t: Translate = translate
): ResolveOutcome {
  const parsed = parseExecutionHostId(source.executionHostId)
  if (!parsed) {
    return refuseExplicitOpen('unresolved_host', t)
  }
  if (parsed.kind === 'runtime') {
    if (source.runtimeEnvironmentId !== parsed.environmentId || source.externalSshTargetId) {
      return refuseExplicitOpen('host_mismatch', t)
    }
    if (
      refuseStoppedWslHostFile(
        { target: { kind: 'environment', environmentId: parsed.environmentId } },
        source.filePath,
        reportErrors
      )
    ) {
      return { ok: false }
    }
  } else if (parsed.kind === 'ssh') {
    if (
      source.runtimeEnvironmentId ||
      (source.externalSshTargetId && source.externalSshTargetId !== parsed.targetId)
    ) {
      return refuseExplicitOpen('host_mismatch', t)
    }
  } else if (source.runtimeEnvironmentId || source.externalSshTargetId) {
    return refuseExplicitOpen('host_mismatch', t)
  }

  const display = displayForExplicitOpenWorkspace(source.executionHostId, source.worktreeId)
  if (!display) {
    return refuseExplicitOpen('host_unavailable', t)
  }
  const file: ExplicitOpenFileResource = {
    filePath: source.filePath,
    relativePath: source.relativePath,
    language: source.language,
    ...(source.runtimeEnvironmentId ? { runtimeEnvironmentId: source.runtimeEnvironmentId } : {}),
    ...(source.externalSshTargetId ? { externalSshTargetId: source.externalSshTargetId } : {}),
    ...(source.readOnly ? { readOnly: true } : {})
  }
  const position =
    source.position &&
    Number.isInteger(source.position.line) &&
    source.position.line >= 1 &&
    Number.isInteger(source.position.column) &&
    source.position.column >= 1
      ? source.position
      : undefined
  return {
    ok: true,
    resolved: {
      origin: { display },
      display,
      file,
      ...(position ? { position } : {})
    }
  }
}
