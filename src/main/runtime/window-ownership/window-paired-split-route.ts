import { toRuntimeExecutionHostId } from '../../../shared/execution-host/execution-host'
import type { WorkspaceIdentity } from '../../../shared/window-ownership/window-claims'
import { clientLayoutCommand } from '../../../shared/workspace-layout/client-views/workspace-layout-client-command'
import {
  layoutGroupsVisibility,
  type LayoutClientVisibility
} from '../../../shared/workspace-layout/client-views/workspace-layout-client-visibility'
import type { DesktopPairedServer } from '../../../shared/workspace-layout/editor-tabs/editor-resource-identity'
import type {
  LayoutApplyReply,
  LayoutCommand
} from '../../../shared/workspace-layout/workspace-layout-command-types'
import type { WorkspaceLayout } from '../../../shared/workspace-layout/workspace-layout-model'
import {
  getExecutionHostIdFromWorktreeHostIdentity,
  getWorktreeIdFromHostIdentity
} from '../../../shared/worktree/host-qualified-identity'
import { startSpan } from '../../observability/tracer'
import {
  currentWindowWriteAttribution,
  runWithWindowWriteAttribution,
  windowWriteTraceAttributes,
  type WindowWriteAttribution
} from '../../observability/window-write-attribution'
import type { WindowLayoutCommand } from '../terminal/layout/runtime-layout-apply'
import type { RemoteSplitWorkspaceLayouts } from '../workspace-layout/remote-server-layout-client'
import type { SplitWorkspaceLayoutDeps } from './runtime-split-workspace-layout'
import { ownerOfWorkspace, type GroupTransferContext } from './window-group-commit'
import { shareOf } from './window-group-ownership'
import { movedTabIdsOf, routeSplitWorkspaceCommand } from './window-group-routing'
import { workspaceIdentityFor } from './workspace-identity-resolution'

export type PairedSplitOwnershipCommand = Extract<
  WindowLayoutCommand,
  { type: 'splitGroup' | 'createEmptyGroup' | 'moveTab' | 'moveTabs' }
>

export function isPairedSplitOwnershipCommand(
  command: LayoutCommand | WindowLayoutCommand
): command is PairedSplitOwnershipCommand {
  return (
    command.type === 'splitGroup' ||
    command.type === 'createEmptyGroup' ||
    command.type === 'moveTab' ||
    command.type === 'moveTabs'
  )
}

export function traceRejectedLayoutWrite(
  commandType: WindowLayoutCommand['type'],
  attribution: WindowWriteAttribution | undefined
): void {
  const span = startSpan('persistence.terminal-topology', {
    attributes: {
      kind: 'persistence',
      'topology.kind': 'apply_layout',
      'topology.outcome': 'refused',
      'topology.refusal': 'window_not_owned',
      'layout.command': commandType,
      ...windowWriteTraceAttributes(attribution)
    }
  })
  span.end()
}

type ResolvedPairedSplitRoute = {
  readonly host: ReturnType<typeof toRuntimeExecutionHostId>
  readonly ws: WorkspaceIdentity
  readonly key: string
  readonly command: PairedSplitOwnershipCommand
  readonly remote: RemoteSplitWorkspaceLayouts
  readonly validate: () => boolean
}

export function resolvePairedSplitRoute(
  deps: SplitWorkspaceLayoutDeps,
  command: PairedSplitOwnershipCommand,
  windowKey: string | undefined,
  server: DesktopPairedServer
): ResolvedPairedSplitRoute | null {
  const host = toRuntimeExecutionHostId(server.environmentId)
  const embedded = getExecutionHostIdFromWorktreeHostIdentity(command.workspace)
  if (!windowKey || (embedded && embedded !== host)) {
    return null
  }
  const ws = workspaceIdentityFor(command.workspace, host)
  const key = getWorktreeIdFromHostIdentity(ws)
  const remote = deps.remoteLayouts?.()
  const session = remote?.activeSessionOf?.(ws)
  if (!remote || !session) {
    return null
  }
  const generation = session.streamGeneration
  const validate = (): boolean =>
    remote.isPureClientHost(host) &&
    remote.activeSessionOf?.(ws) === session &&
    session.environmentId === server.environmentId &&
    session.streamGeneration === generation &&
    session.statusIdentity === `${server.pairingRevision}:${server.runtimeId}` &&
    session.cache.status === 'live' &&
    session.cache.epoch === server.epoch &&
    !!remote.readWorkspace(ws) &&
    session.fanout.hasWorkspace(windowKey, key) &&
    (command.type !== 'createEmptyGroup' || remote.supportsEmptyGroups?.(ws) === true)
  const normalized: PairedSplitOwnershipCommand =
    command.workspace === key ? command : { ...command, workspace: key }
  return { host, ws, key, command: normalized, remote, validate }
}

function enforcePairedSplitVisibility(
  host: ReturnType<typeof toRuntimeExecutionHostId>,
  layout: WorkspaceLayout,
  command: PairedSplitOwnershipCommand,
  visibility: LayoutClientVisibility | undefined
):
  | { readonly ok: true; readonly command: PairedSplitOwnershipCommand }
  | { readonly ok: false; readonly code: 'group_not_found' | 'tab_not_found' } {
  if (!visibility) {
    return { ok: true, command }
  }
  const checked = clientLayoutCommand(
    {
      hostId: host,
      workspaces: { [command.workspace]: layout },
      records: {},
      legacy: { terminalRowOwners: {} }
    },
    command,
    visibility
  )
  if (checked.type === 'refused') {
    return { ok: false, code: checked.code }
  }
  if (!isPairedSplitOwnershipCommand(checked)) {
    return { ok: false, code: 'group_not_found' }
  }
  for (const tabId of movedTabIdsOf(checked)) {
    const tab = layout.tabs.find((entry) => entry.id === tabId)
    if (tab && !visibility.tab(tab)) {
      return { ok: false, code: 'tab_not_found' }
    }
  }
  return { ok: true, command: checked }
}

export type PairedSplitCommandRequest = {
  readonly deps: SplitWorkspaceLayoutDeps
  readonly command: PairedSplitOwnershipCommand
  readonly windowKey: string
  readonly base: LayoutClientVisibility | undefined
  readonly server: DesktopPairedServer
  readonly onWindowNotOwned: () => void
}

export async function executePairedSplitCommand(
  ctx: GroupTransferContext,
  request: PairedSplitCommandRequest
): Promise<LayoutApplyReply> {
  const { deps, command, windowKey, base, server, onWindowNotOwned } = request
  const route = resolvePairedSplitRoute(deps, command, windowKey, server)
  if (!route || !route.validate()) {
    return { ok: false, code: 'host_not_owned' }
  }
  const { state, ports } = ctx
  const renderer = ports.windows.getRendererId?.(windowKey)
  while (state.isTransferring(route.ws)) {
    if (!(await state.waitForLayoutWrite(route.ws))) {
      return { ok: false, code: 'group_set_changed' }
    }
  }
  if (!route.validate()) {
    return { ok: false, code: 'host_not_owned' }
  }
  if (
    state.frozenForQuit ||
    state.closingWindows.has(windowKey) ||
    !ports.windows.isLive(windowKey) ||
    renderer !== ports.windows.getRendererId?.(windowKey)
  ) {
    return { ok: false, code: 'window_not_owned' }
  }
  const share = shareOf(state, state.readWorkspace, windowKey, route.ws)
  if (ownerOfWorkspace(state, route.ws) !== windowKey && share.kind === 'none') {
    onWindowNotOwned()
    return { ok: false, code: 'window_not_owned' }
  }
  const layout = route.remote.readWorkspace(route.ws)
  if (!layout) {
    return { ok: false, code: 'host_not_owned' }
  }
  const shown =
    share.kind === 'all'
      ? undefined
      : layoutGroupsVisibility(layout, share.kind === 'groups' ? share.groupIds : new Set())
  const visibility: LayoutClientVisibility | undefined =
    shown && base ? { ...shown, tab: (tab) => shown.tab(tab) && base.tab(tab) } : (shown ?? base)
  const visible = enforcePairedSplitVisibility(route.host, layout, route.command, visibility)
  if (!visible.ok) {
    return { ok: false, code: visible.code }
  }
  const routed = routeSplitWorkspaceCommand(
    ctx,
    (workspaceKey) => (workspaceKey === route.key ? route.ws : null),
    visible.command,
    visibility,
    route.validate
  )
  if (routed) {
    return routed
  }
  const unlock = state.lockLayoutWrite(route.ws)
  try {
    return (
      (await route.remote.applyDirect?.(route.ws, visible.command)) ?? {
        ok: false,
        code: 'host_not_owned'
      }
    )
  } finally {
    unlock()
  }
}

export function dispatchPairedSplitClient(
  deps: SplitWorkspaceLayoutDeps,
  command: WindowLayoutCommand,
  windowKey: string | undefined,
  base: LayoutClientVisibility | undefined,
  desktopServer: DesktopPairedServer | undefined
): Promise<LayoutApplyReply> | null {
  if (desktopServer !== undefined) {
    if (!windowKey || !isPairedSplitOwnershipCommand(command)) {
      return Promise.resolve({ ok: false, code: 'host_not_owned' })
    }
    const active = currentWindowWriteAttribution()
    const attribution = active?.windowKey === windowKey ? active : { windowKey }
    return runWithWindowWriteAttribution(attribution, () =>
      deps.ownership.groups.applyPairedSplitCommand({
        deps,
        command,
        windowKey,
        base,
        server: desktopServer,
        onWindowNotOwned: () => traceRejectedLayoutWrite(command.type, attribution)
      })
    )
  }
  if (windowKey !== undefined && isPairedSplitOwnershipCommand(command)) {
    const ws = deps.resolveWorkspace(command.workspace)
    const host = getExecutionHostIdFromWorktreeHostIdentity(ws)
    if (host && deps.remoteLayouts?.()?.isPureClientHost(host)) {
      return Promise.resolve({ ok: false, code: 'host_not_owned' })
    }
  }
  return null
}
