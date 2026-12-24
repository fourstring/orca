import { normalizeRuntimePathSeparators } from '../../file-access/cross-platform-path'
import {
  getCurrentLocalPlatform,
  parseExecutionHostId,
  type ExecutionHostId
} from '../../execution-host/execution-host'

export type DesktopPairedServer = {
  environmentId: string
  pairingRevision: number
  runtimeId: string
  epoch?: string
}

export type DesktopEditorAdmission = {
  server?: DesktopPairedServer
  implicitRoot?: true
  recover?: true
}

export type OpenedFile = {
  filePath: string
  runtimeEnvironmentId?: string | null
  externalSshTargetId?: string | null
}

export function editorBufferPathKey(filePath: string, windows: boolean): string {
  const drive = /^[A-Za-z]:[\\/]/.test(filePath)
  if (!drive && !filePath.startsWith('\\\\') && !(windows && filePath.startsWith('//'))) {
    return filePath
  }
  const slashed = normalizeRuntimePathSeparators(filePath)
  const end = drive ? 1 : slashed.indexOf('/', 2)
  return end === -1
    ? slashed.toLowerCase()
    : slashed.slice(0, end).toLowerCase() + slashed.slice(end)
}

export function sameEditorResource(
  left: OpenedFile,
  right: OpenedFile,
  hostId?: ExecutionHostId
): boolean {
  const host = parseExecutionHostId(hostId)
  const ssh = host?.kind === 'ssh' ? host.targetId : null
  const environment = host?.kind === 'runtime' ? host.environmentId : null
  const windows =
    !environment &&
    !ssh &&
    !left.runtimeEnvironmentId &&
    !left.externalSshTargetId &&
    getCurrentLocalPlatform() === 'win32'
  return (
    (left.runtimeEnvironmentId ?? environment) === (right.runtimeEnvironmentId ?? environment) &&
    (left.externalSshTargetId ?? ssh) === (right.externalSshTargetId ?? ssh) &&
    editorBufferPathKey(left.filePath, windows) === editorBufferPathKey(right.filePath, windows)
  )
}
