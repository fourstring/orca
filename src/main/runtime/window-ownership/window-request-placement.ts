import { toRuntimeExecutionHostId } from '../../../shared/execution-host/execution-host'
import { toRemoteRuntimePtyId } from '../../../shared/remote-runtime/remote-runtime-pty-id'
import { workspaceIdentityOf } from '../../../shared/window-ownership/window-claims'
import { ownerOfGroup } from '../../../shared/window-ownership/window-group-claims'
import { addressesFile } from '../../../shared/window-ownership/window-group-layout-moves'
import { isPathInsideWorkspaceRoot } from '../../../shared/window-ownership/window-open-file'
import {
  resolveExplicitWindow,
  resolveTargetOwner,
  resolveWindowShare
} from '../../../shared/window-ownership/window-placement'
import type {
  WindowDestination,
  WindowRouteQuery,
  WindowRouteResult
} from '../../../shared/window-ownership/window-request-route'
import type { NoteCandidate } from '../../../shared/window-ownership/window-request'
import type { WorkspaceLayout } from '../../../shared/workspace-layout/workspace-layout-model'
import { groupOfTab, ownershipLevelsOf } from './window-group-ownership'
import type { SplitWorkspaceLayoutDeps } from './runtime-split-workspace-layout'
import type { GroupTransferContext } from './window-group-commit'

export function readDisplay(
  deps: SplitWorkspaceLayoutDeps,
  scope: WindowRouteQuery['display'],
  options?: { readonly allowColdRemote?: boolean }
) {
  const { hostId, workspaceKey, server } = scope
  if (hostId.startsWith('runtime:')) {
    const remote = deps.remoteLayouts?.()
    if (!server || !remote?.isPureClientHost(hostId)) {
      return { ok: false, reason: 'unsupported' } as const
    }
    const identity = workspaceIdentityOf(hostId, workspaceKey)
    const session = remote.activeSessionOf?.(identity)
    if (
      !session ||
      session.cache.status !== 'live' ||
      session.statusIdentity !== `${server.pairingRevision}:${server.runtimeId}` ||
      session.cache.epoch !== server.epoch
    ) {
      return { ok: false, reason: 'stale_layout' } as const
    }
    const layout = remote.readWorkspace(identity)
    const actualHost = toRuntimeExecutionHostId(session.environmentId)
    if (!layout) {
      // Cold remote workspaces are absent from the live full snapshot; raw entries that failed translation stay unavailable.
      const canReadCold =
        options?.allowColdRemote === true &&
        session.cache.hadLiveSnapshot === true &&
        typeof session.cache.get === 'function' &&
        session.cache.get(workspaceKey) === undefined &&
        typeof session.fanout.canReceiveWorkspace === 'function'
      if (!canReadCold) {
        return { ok: false, reason: 'layout_unavailable' } as const
      }
      const emptyLayout: WorkspaceLayout = { worktreeId: workspaceKey, tabs: [], groups: [] }
      return {
        ok: true,
        isColdRemote: true,
        display: workspaceIdentityOf(actualHost, workspaceKey),
        layout: emptyLayout,
        generation: session.streamGeneration,
        subscribed: (key: string) =>
          Boolean(session.fanout.canReceiveWorkspace?.(key, workspaceKey)),
        environmentId: session.environmentId
      } as const
    }
    return {
      ok: true,
      isColdRemote: false,
      display: workspaceIdentityOf(actualHost, layout.worktreeId),
      layout,
      generation: session.streamGeneration,
      subscribed: (key: string) => session.fanout.hasWorkspace(key, workspaceKey),
      environmentId: session.environmentId
    } as const
  }
  const partitionId = deps.sessionHostOf(workspaceKey)
  if (server || partitionId !== hostId) {
    return { ok: false, reason: 'display_mismatch' } as const
  }
  const partition = deps.readPartition(partitionId)?.layout
  const layout = partition?.workspaces[workspaceKey]
  if (!partition || !layout) {
    return { ok: false, reason: 'layout_unavailable' } as const
  }
  return {
    ok: true,
    isColdRemote: false,
    display: workspaceIdentityOf(partition.hostId, layout.worktreeId),
    layout,
    generation: 0,
    subscribed: () => true,
    environmentId: undefined
  } as const
}

export type DisplayRead = Extract<ReturnType<typeof readDisplay>, { ok: true }>

function verifyCrossWorkspaceRouteOrigin(
  deps: SplitWorkspaceLayoutDeps,
  ctx: GroupTransferContext,
  query: WindowRouteQuery,
  owners: ReturnType<typeof ownershipLevelsOf>,
  isLive: (key: string) => boolean,
  resolvedTargetRow?: ReturnType<GroupTransferContext['ports']['catalog']['findWorkspaceRow']>
):
  | {
      ok: true
      targetRow: ReturnType<GroupTransferContext['ports']['catalog']['findWorkspaceRow']>
    }
  | { ok: false; reason: Extract<WindowRouteResult, { ok: false }>['reason'] } {
  const { origin, source, display: targetDisplay } = query
  if (!origin || query.intent.op !== 'openFile' || origin.display.hostId !== targetDisplay.hostId) {
    return { ok: false, reason: 'display_mismatch' }
  }
  const originIdentity = workspaceIdentityOf(origin.display.hostId, origin.display.workspaceKey)
  if (ctx.state.isTransferring(originIdentity)) {
    return { ok: false, reason: 'stale_layout' }
  }
  const originRead = readDisplay(deps, origin.display)
  if (!originRead.ok) {
    return originRead
  }
  const originShare = resolveWindowShare(
    { display: originIdentity, windowKey: source.windowKey },
    { ...originRead, owners, isLive }
  )
  if (!originShare.ok) {
    return originShare
  }
  if (!originRead.subscribed(source.windowKey)) {
    return { ok: false, reason: 'stale_layout' }
  }
  const sourceGroupId = groupOfTab(originRead.layout, origin.sourceTabId)
  if (!sourceGroupId || ownerOfGroup(owners, originIdentity, sourceGroupId) !== source.windowKey) {
    return { ok: false, reason: 'no_share' }
  }
  const targetRow =
    resolvedTargetRow ??
    ctx.ports.catalog.findWorkspaceRow(targetDisplay.hostId, targetDisplay.workspaceKey)
  if (!targetRow.exists || !isPathInsideWorkspaceRoot(origin.filePath, targetRow.path)) {
    return { ok: false, reason: 'no_share' }
  }
  return { ok: true, targetRow }
}

export function resolveWindowRequestPlacement(
  deps: SplitWorkspaceLayoutDeps,
  { state, ports }: GroupTransferContext,
  query: WindowRouteQuery,
  resolvedTargetRow?: ReturnType<GroupTransferContext['ports']['catalog']['findWorkspaceRow']>
): WindowRouteResult {
  const { source, intent } = query
  const display = workspaceIdentityOf(query.display.hostId, query.display.workspaceKey)
  if (state.frozenForQuit || state.isTransferring(display)) {
    return { ok: false, reason: 'stale_layout' }
  }
  const { windows } = ports
  const isLive = (key: string) => !state.closingWindows.has(key) && windows.isLive(key)
  const documentOf = (key: string) => windows.getDocumentGeneration?.(key)
  const owners = ownershipLevelsOf(state)
  if (documentOf(source.windowKey) !== source.doc) {
    return { ok: false, reason: 'window_unavailable' }
  }
  const crossWorkspace =
    query.origin !== undefined && query.origin.display.workspaceKey !== query.display.workspaceKey
  if (query.origin && intent.op !== 'openFile') {
    return { ok: false, reason: 'display_mismatch' }
  }
  let allowColdRemote = false
  if (crossWorkspace) {
    const verified = verifyCrossWorkspaceRouteOrigin(
      deps,
      { state, ports, quiesceTimeoutMs: 0, targetReadyTimeoutMs: 0 },
      query,
      owners,
      isLive,
      resolvedTargetRow
    )
    if (!verified.ok) {
      return verified
    }
    allowColdRemote =
      intent.op === 'openFile' &&
      !intent.view &&
      !intent.selection &&
      !verified.targetRow.isFloating
  }
  const read = readDisplay(deps, query.display, { allowColdRemote })
  if (!read.ok) {
    return read
  }
  const current = { ...read, owners, isLive }
  if (!crossWorkspace) {
    const origin = resolveWindowShare({ display, windowKey: source.windowKey }, current)
    if (!origin.ok) {
      return origin
    }
    if (!read.subscribed(source.windowKey)) {
      return { ok: false, reason: 'stale_layout' }
    }
  }
  const destination = (windowKey: string, groupId?: string, tabId?: string): WindowRouteResult => {
    const doc = documentOf(windowKey)
    if (!doc || !read.subscribed(windowKey)) {
      return { ok: false, reason: 'window_unavailable' }
    }
    return {
      ok: true,
      generation: read.generation,
      targets: [{ windowKey, doc, groupId, tabId }]
    }
  }
  const locate = (target: NoteCandidate['target']) => {
    if (target.kind === 'terminal') {
      const incarnation = read.layout.leaves?.[target.leafId]?.incarnationId
      const environment = read.environmentId
      if (
        (environment && target.ptyId !== toRemoteRuntimePtyId(target.handle, environment)) ||
        (incarnation && incarnation !== target.incarnationId)
      ) {
        return { ok: false, reason: 'binding_changed' } as const
      }
    }
    return resolveTargetOwner({ ...target, display }, current)
  }
  if (intent.op === 'deliverNotes') {
    const owner = locate(intent.target)
    return owner.ok ? destination(owner.windowKey, owner.groupId, owner.tabId) : owner
  }
  if (intent.op === 'openFile') {
    const { windowKey, selection, view } = intent
    if (selection && selection.doc !== documentOf(windowKey)) {
      return { ok: false, reason: 'window_unavailable' }
    }
    const placement = resolveExplicitWindow(
      { display, windowKey },
      current,
      selection && { display, windowKey, activeGroupId: selection.activeGroupId }
    )
    if (!placement.ok) {
      if (
        placement.reason === 'owner_empty' &&
        read.isColdRemote &&
        (!documentOf(windowKey) || !read.subscribed(windowKey))
      ) {
        return { ok: false, reason: 'window_unavailable' }
      }
      return placement
    }
    if (!view) {
      return destination(windowKey, placement.groupId)
    }
    const tab = read.layout.tabs.find((entry) => entry.id === view.tabId)
    if (
      (tab?.kind !== 'editor' && tab?.kind !== 'diff') ||
      !addressesFile(tab.kind, read.layout.editorViews?.[tab.id]?.view)
    ) {
      return { ok: false, reason: 'missing_tab' }
    }
    const actual = resolveTargetOwner({ ...view, display, kind: tab.kind }, current)
    if (!actual.ok) {
      return actual
    }
    return actual.windowKey === windowKey
      ? destination(windowKey, actual.groupId, actual.tabId)
      : { ok: false, reason: 'moved' }
  }
  const targets: WindowDestination[] = []
  const holders = new Set(
    read.layout.groups.map((group) => ownerOfGroup(owners, display, group.id))
  )
  for (const windowKey of holders) {
    const doc = documentOf(windowKey)
    if (targets.length < 64 && doc && isLive(windowKey) && read.subscribed(windowKey)) {
      targets.push({ windowKey, doc })
    }
  }
  const verify = intent.verify
  if (verify) {
    if (!targets.some((row) => row.windowKey === verify.windowKey && row.doc === verify.doc)) {
      return { ok: false, reason: 'moved' }
    }
    for (const item of verify.items) {
      const owner = locate(item.target)
      if (!owner.ok || owner.windowKey !== verify.windowKey || owner.tabId !== item.tabId) {
        return { ok: false, reason: 'binding_changed' }
      }
    }
  }
  return {
    ok: true,
    generation: read.generation,
    targets,
    ...(targets.length < holders.size ? { partial: true } : {})
  }
}
