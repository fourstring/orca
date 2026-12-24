import type { WorkspaceIdentity } from '../../../shared/window-ownership/window-claims'
import type { LayoutApplyReply } from '../../../shared/workspace-layout/workspace-layout-command-types'
import type { WindowLayoutCommand } from '../terminal/layout/runtime-layout-apply'
import type { RemoteServerLayoutManager } from '../workspace-layout/remote-server-layout-client'

export function applyPureClientRemoteLayoutCommand(
  remoteServerLayouts: Pick<RemoteServerLayoutManager, 'applyDirect'>,
  resolveWorkspace: (workspaceKey: string) => WorkspaceIdentity,
  command: WindowLayoutCommand
): Promise<LayoutApplyReply> | null {
  if (
    command.type !== 'splitGroup' &&
    command.type !== 'createEmptyGroup' &&
    command.type !== 'moveTab' &&
    command.type !== 'moveTabs'
  ) {
    return null
  }
  return remoteServerLayouts.applyDirect(resolveWorkspace(command.workspace), command)
}
