import {
  parseExecutionHostId,
  type ExecutionHostId
} from '../../../shared/execution-host/execution-host'
import {
  MAIN_WINDOW_KEY,
  workspaceIdentityOf,
  type WorkspaceIdentity
} from '../../../shared/window-ownership/window-claims'
import { ownerOfGroup } from '../../../shared/window-ownership/window-group-claims'
import {
  isPathInsideWorkspaceRoot,
  type ExplicitOpenFileListCoreArgs,
  type ExplicitOpenFileListResult,
  type ExplicitOpenFileOrigin,
  type ExplicitOpenFileResource,
  type ExplicitOpenRefusalReason,
  type ExplicitOpenWindowCandidate
} from '../../../shared/window-ownership/window-open-file'
import { resolveWindowShare } from '../../../shared/window-ownership/window-placement'
import type { WindowRequest } from '../../../shared/window-ownership/window-request'
import type { LayoutEditorFile } from '../../../shared/workspace-layout/workspace-layout-model'
import type { SplitWorkspaceLayoutDeps } from './runtime-split-workspace-layout'
import { ownerOfWorkspace, type GroupTransferContext } from './window-group-commit'
import { groupOfTab, ownershipLevelsOf, shareOf } from './window-group-ownership'
import { describeOwnedWindowTitle } from './window-ownership-listing'
import { readDisplay, type DisplayRead } from './window-request-placement'

export {
  buildConflictPayload,
  locateSurvivingTab,
  matchingFileTabs,
  pickPreferredMatch,
  type MatchedFileTab
} from './window-explicit-file-open-matches'

export type ExplicitOpenAuth = {
  readonly ws: WorkspaceIdentity
  readonly hostId: ExecutionHostId
  readonly workspaceKey: string
  readonly targetRead: DisplayRead
  readonly targetRow: ReturnType<GroupTransferContext['ports']['catalog']['findWorkspaceRow']>
  readonly owners: ReturnType<typeof ownershipLevelsOf>
  readonly isLive: (windowKey: string) => boolean
}

export function windowNumberOf(ctx: GroupTransferContext, windowKey: string): number {
  if (windowKey === MAIN_WINDOW_KEY) {
    return 1
  }
  return ctx.state.windowNumberByKey.get(windowKey) ?? ctx.state.assignWindowNumber(windowKey)
}

export function buildLayoutEditorFile(file: ExplicitOpenFileResource): LayoutEditorFile {
  return {
    filePath: file.filePath,
    relativePath: file.relativePath,
    language: file.language,
    ...(file.runtimeEnvironmentId ? { runtimeEnvironmentId: file.runtimeEnvironmentId } : {}),
    ...(file.externalSshTargetId ? { externalSshTargetId: file.externalSshTargetId } : {}),
    ...(file.readOnly ? { readOnly: true } : {})
  }
}

function fileMatchesHost(
  hostId: ExecutionHostId,
  file: ExplicitOpenFileResource,
  targetRootPath: string | undefined
): boolean {
  const parsed = parseExecutionHostId(hostId)
  if (!parsed) {
    return false
  }
  if (parsed.kind === 'runtime') {
    if (file.runtimeEnvironmentId !== parsed.environmentId || file.externalSshTargetId) {
      return false
    }
    // Never transfer source-terminal-only read-only grants outside the target workspace.
    if (file.readOnly && !isPathInsideWorkspaceRoot(file.filePath, targetRootPath)) {
      return false
    }
    return true
  }
  if (parsed.kind === 'ssh') {
    return (
      !file.runtimeEnvironmentId &&
      (!file.externalSshTargetId || file.externalSshTargetId === parsed.targetId)
    )
  }
  return !file.runtimeEnvironmentId && !file.externalSshTargetId
}

export function verifyExplicitOpenAuthorization(
  deps: SplitWorkspaceLayoutDeps,
  ctx: GroupTransferContext,
  args: {
    readonly source: { readonly windowKey: string; readonly doc: string }
    readonly origin: ExplicitOpenFileOrigin
    readonly display: WindowRequest['display']
    readonly file: ExplicitOpenFileResource
  },
  resolvedTargetRow?: ExplicitOpenAuth['targetRow']
): { ok: true; auth: ExplicitOpenAuth } | { ok: false; reason: ExplicitOpenRefusalReason } {
  const { state, ports } = ctx
  const { source, origin, display: targetDisplay, file } = args
  const isLive = (key: string) => !state.closingWindows.has(key) && ports.windows.isLive(key)
  if (state.frozenForQuit || !isLive(source.windowKey)) {
    return { ok: false, reason: 'window_unavailable' }
  }
  if (ports.windows.getDocumentGeneration?.(source.windowKey) !== source.doc) {
    return { ok: false, reason: 'window_unavailable' }
  }
  if (origin.display.hostId !== targetDisplay.hostId) {
    return { ok: false, reason: 'display_mismatch' }
  }
  const hostId = targetDisplay.hostId
  const ws = workspaceIdentityOf(hostId, targetDisplay.workspaceKey)
  if (state.isTransferring(ws)) {
    return { ok: false, reason: 'stale_layout' }
  }
  const owners = ownershipLevelsOf(state)
  const targetRow =
    resolvedTargetRow ?? ports.catalog.findWorkspaceRow(hostId, targetDisplay.workspaceKey)
  if (!fileMatchesHost(hostId, file, targetRow.path)) {
    return { ok: false, reason: 'unauthorized_resource' }
  }
  const crossWorkspace = origin.display.workspaceKey !== targetDisplay.workspaceKey
  if (crossWorkspace) {
    const originWs = workspaceIdentityOf(origin.display.hostId, origin.display.workspaceKey)
    if (state.isTransferring(originWs)) {
      return { ok: false, reason: 'stale_layout' }
    }
    const originRead = readDisplay(deps, origin.display)
    if (!originRead.ok) {
      return originRead
    }
    const originShare = resolveWindowShare(
      { display: originWs, windowKey: source.windowKey },
      { ...originRead, owners, isLive }
    )
    if (!originShare.ok) {
      return originShare
    }
    if (!originRead.subscribed(source.windowKey)) {
      return { ok: false, reason: 'stale_layout' }
    }
    const sourceGroupId = origin.sourceTabId
      ? groupOfTab(originRead.layout, origin.sourceTabId)
      : undefined
    if (
      !origin.sourceTabId ||
      !sourceGroupId ||
      ownerOfGroup(owners, originWs, sourceGroupId) !== source.windowKey
    ) {
      return { ok: false, reason: 'forbidden' }
    }
    if (!targetRow.exists || !isPathInsideWorkspaceRoot(file.filePath, targetRow.path)) {
      return { ok: false, reason: 'unauthorized_resource' }
    }
  }
  const targetRead = readDisplay(deps, targetDisplay, {
    allowColdRemote: crossWorkspace && targetRow.exists && !targetRow.isFloating
  })
  if (!targetRead.ok) {
    return targetRead
  }
  if (!crossWorkspace) {
    const sameShare = resolveWindowShare(
      { display: ws, windowKey: source.windowKey },
      { ...targetRead, owners, isLive }
    )
    if (!sameShare.ok) {
      return sameShare
    }
    if (!targetRead.subscribed(source.windowKey)) {
      return { ok: false, reason: 'stale_layout' }
    }
  }
  return {
    ok: true,
    auth: {
      ws,
      hostId,
      workspaceKey: targetDisplay.workspaceKey,
      targetRead,
      targetRow,
      owners,
      isLive
    }
  }
}

export function listExplicitOpenFileWindows(
  deps: SplitWorkspaceLayoutDeps,
  ctx: GroupTransferContext,
  args: ExplicitOpenFileListCoreArgs,
  resolvedTargetRow?: ExplicitOpenAuth['targetRow']
): ExplicitOpenFileListResult {
  const verified = verifyExplicitOpenAuthorization(deps, ctx, args, resolvedTargetRow)
  if (!verified.ok) {
    return verified
  }
  const { ws, hostId, targetRead, targetRow, isLive } = verified.auth
  const keys = new Set<string>([ownerOfWorkspace(ctx.state, ws)])
  for (const holder of ctx.state.appliedGroups.get(ws)?.values() ?? []) {
    keys.add(holder)
  }
  const windows: ExplicitOpenWindowCandidate[] = []
  for (const windowKey of keys) {
    if (!isLive(windowKey) || !targetRead.subscribed(windowKey)) {
      continue
    }
    const share = shareOf(ctx.state, () => targetRead.layout, windowKey, ws)
    if (share.kind === 'none') {
      continue
    }
    windows.push({
      windowKey,
      windowNumber: windowNumberOf(ctx, windowKey),
      title: describeOwnedWindowTitle(ctx.state, ctx.ports, windowKey),
      isCurrent: windowKey === args.source.windowKey,
      ownerEmpty:
        targetRead.layout.groups.length === 0 ||
        (share.kind === 'groups' && share.groupIds.size === 0)
    })
  }
  windows.sort((a, b) => a.windowNumber - b.windowNumber)
  const liveRegistered = new Set(
    (ctx.ports.windows.listRegisteredWindowKeys?.() ?? []).filter(isLive)
  )
  for (const candidate of windows) {
    liveRegistered.add(candidate.windowKey)
  }
  const hasMultipleLiveWindows = liveRegistered.size > 1
  const canOpenNewWindow =
    !targetRow.isArchived && !targetRow.isFloating && !ctx.ports.layout.isOutdatedHost?.(hostId)
  return { ok: true, windows, hasMultipleLiveWindows, canOpenNewWindow }
}
