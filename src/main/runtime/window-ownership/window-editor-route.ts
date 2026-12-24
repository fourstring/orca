import { toRuntimeExecutionHostId } from '../../../shared/execution-host/execution-host'
import type { DesktopEditorAdmission } from '../../../shared/workspace-layout/editor-tabs/editor-resource-identity'
import {
  getExecutionHostIdFromWorktreeHostIdentity,
  getWorktreeIdFromHostIdentity
} from '../../../shared/worktree/host-qualified-identity'
import { parseOwnedEditorFileId } from '../../../shared/workspace-session/workspace-session-pane-ownership'
import { workspaceIdentityFor } from './workspace-identity-resolution'
import type { SplitWorkspaceLayoutDeps } from './runtime-split-workspace-layout'
import type { EditorOpen } from './window-editor-admission'
import type { LayoutApplyReply } from '../../../shared/workspace-layout/workspace-layout-command-types'

export function resolveEditorRoute(
  deps: SplitWorkspaceLayoutDeps,
  request: EditorOpen,
  windowKey: string | undefined,
  desktop: DesktopEditorAdmission | undefined,
  localApply: (command: EditorOpen) => Promise<LayoutApplyReply>,
  options?: { readonly allowColdWorkspace?: boolean }
) {
  const server = desktop?.server
  const embedded = getExecutionHostIdFromWorktreeHostIdentity(request.workspace)
  if (!server) {
    const ws = deps.resolveWorkspace(request.workspace)
    const host = getExecutionHostIdFromWorktreeHostIdentity(ws)
    const environment =
      request.file?.runtimeEnvironmentId ?? request.view?.file.runtimeEnvironmentId
    if (
      environment &&
      (!request.view?.file.worktreeId || request.view.file.worktreeId === request.workspace) &&
      deps.remoteLayouts?.()?.isPureClientHost(toRuntimeExecutionHostId(environment))
    ) {
      return null
    }
    const validate = () =>
      deps.resolveWorkspace(request.workspace) === ws &&
      (!embedded || embedded === host) &&
      (!host || !deps.remoteLayouts?.()?.isPureClientHost(host))
    return { ws, command: request, validate, apply: localApply, paired: false }
  }
  const host = toRuntimeExecutionHostId(server.environmentId)
  const ws = workspaceIdentityFor(request.workspace, host)
  const key = getWorktreeIdFromHostIdentity(ws)
  const remote = deps.remoteLayouts?.()
  const session = remote?.activeSessionOf?.(ws)
  const generation = session?.streamGeneration
  const file = request.file ?? request.view?.file
  const owned = request.fileId && parseOwnedEditorFileId(request.fileId)
  const diff = request.fileId?.startsWith('editor-diff:') ? request.fileId.split(':') : undefined
  if (
    !windowKey ||
    !session ||
    !remote ||
    (embedded && embedded !== host) ||
    [request.file, request.view?.file].some(
      (entry) =>
        entry?.runtimeEnvironmentId !== undefined &&
        entry.runtimeEnvironmentId !== session.environmentId
    ) ||
    (diff && diff[2] !== encodeURIComponent(session.environmentId)) ||
    (owned &&
      (owned.runtimeKey !== session.environmentId || (file && owned.filePath !== file.filePath)))
  ) {
    return null
  }
  const hasTargetLayoutOrColdAccess = (): boolean => {
    const raw = typeof session.cache.get === 'function' ? session.cache.get(key) : undefined
    if (raw !== undefined || typeof session.cache.get !== 'function') {
      return Boolean(remote.readWorkspace(ws)) && session.fanout.hasWorkspace(windowKey, key)
    }
    return Boolean(
      options?.allowColdWorkspace &&
      session.cache.hadLiveSnapshot &&
      session.fanout.canReceiveWorkspace?.(windowKey, key)
    )
  }
  const validate = () =>
    remote.isPureClientHost(host) &&
    remote.activeSessionOf?.(ws) === session &&
    session.environmentId === server.environmentId &&
    session.streamGeneration === generation &&
    session.statusIdentity === `${server.pairingRevision}:${server.runtimeId}` &&
    session.cache.status === 'live' &&
    session.cache.epoch === server.epoch &&
    hasTargetLayoutOrColdAccess()
  const apply = (command: EditorOpen): Promise<LayoutApplyReply> =>
    (validate() && remote.applyDirect?.(ws, command)) ||
    Promise.resolve({ ok: false, code: 'host_not_owned' })
  return { ws, command: { ...request, workspace: key }, validate, apply, paired: true }
}
