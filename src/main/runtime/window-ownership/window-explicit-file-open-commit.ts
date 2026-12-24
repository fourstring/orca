import { randomUUID } from 'node:crypto'
import { workspaceIdentityOf } from '../../../shared/window-ownership/window-claims'
import type {
  ExplicitOpenFileCommitCoreArgs,
  ExplicitOpenFileCommitResult,
  ExplicitOpenFileListCoreArgs,
  ExplicitOpenFileListResult,
  ExplicitOpenFileWaitPublishedCoreArgs,
  ExplicitOpenFileWaitPublishedResult
} from '../../../shared/window-ownership/window-open-file'
import { resolveWindowShare } from '../../../shared/window-ownership/window-placement'
import type { DesktopEditorAdmission } from '../../../shared/workspace-layout/editor-tabs/editor-resource-identity'
import { editorOpenFileId } from '../../../shared/workspace-layout/editor-tabs/workspace-layout-editor-open-file-id'
import type { LayoutApplyReply } from '../../../shared/workspace-layout/workspace-layout-command-types'
import {
  applyClientLayoutCommand,
  type SplitWorkspaceLayoutDeps
} from './runtime-split-workspace-layout'
import { admitEditorOpen, type EditorOpen } from './window-editor-admission'
import { resolveEditorRoute } from './window-editor-route'
import {
  buildConflictPayload,
  buildLayoutEditorFile,
  listExplicitOpenFileWindows,
  locateSurvivingTab,
  matchingFileTabs,
  pickPreferredMatch,
  verifyExplicitOpenAuthorization,
  type ExplicitOpenAuth
} from './window-explicit-file-open'
import {
  mapExplicitOpenLayoutRefusal,
  promoteExplicitOpenTabIfPreview,
  refusedExplicitOpen,
  resolveExplicitOpenConflict
} from './window-explicit-file-open-conflict'
import { pickReusableMatch } from './window-explicit-file-open-matches'
import { openNewFileInNewWindow } from './window-explicit-file-open-new-window'
import {
  waitExplicitOpenTargetPublished,
  waitWithAbortSignal
} from './window-explicit-file-open-published'
import {
  listExplicitOpenFileWindowsAsync,
  resolveWindowRouteAsync,
  verifyCommitWithPairedRoot
} from './window-explicit-open-paired-root'
import { isUnconfirmedApplyReply, type GroupTransferContext } from './window-group-commit'

export { resolveWindowRouteAsync }

function desktopAdmissionOf(
  auth: ExplicitOpenAuth,
  display: ExplicitOpenFileCommitCoreArgs['display']
): DesktopEditorAdmission | undefined {
  if (!auth.targetRead.environmentId || !display.server) {
    return undefined
  }
  return {
    server: {
      environmentId: auth.targetRead.environmentId,
      pairingRevision: display.server.pairingRevision,
      runtimeId: display.server.runtimeId,
      ...(display.server.epoch !== undefined ? { epoch: display.server.epoch } : {})
    }
  }
}

export async function commitExplicitOpenFile(
  deps: SplitWorkspaceLayoutDeps,
  ctx: GroupTransferContext,
  args: ExplicitOpenFileCommitCoreArgs,
  signal?: AbortSignal
): Promise<ExplicitOpenFileCommitResult> {
  if (signal?.aborted) {
    return refusedExplicitOpen('cancelled')
  }
  const startedAt = Date.now()
  const ws = workspaceIdentityOf(args.display.hostId, args.display.workspaceKey)
  while (ctx.state.isTransferring(ws)) {
    const ok = await waitWithAbortSignal(() => ctx.state.waitForLayoutWrite(ws), signal)
    if (!ok) {
      return refusedExplicitOpen(signal?.aborted ? 'cancelled' : 'stale_layout')
    }
  }
  const verified = await verifyCommitWithPairedRoot(deps, ctx, args, startedAt, signal)
  if (!verified.ok) {
    return refusedExplicitOpen(verified.reason)
  }
  const { auth, effectiveArgs, reuseTargetRow } = verified
  const matches = matchingFileTabs(
    auth.targetRead.layout,
    auth.ws,
    auth.hostId,
    args.file,
    auth.owners
  )
  const targetKey = args.target.kind === 'window' ? args.target.windowKey : null
  const otherMatches = matches.filter((entry) => entry.windowKey !== targetKey)
  if (otherMatches.length > 0) {
    return resolveExplicitOpenConflict(deps, ctx, effectiveArgs, auth, otherMatches, signal)
  }
  if (args.resolution) {
    return refusedExplicitOpen('conflict_changed')
  }
  if (args.target.kind === 'new-window') {
    return openNewFileInNewWindow(deps, ctx, effectiveArgs, auth, signal, reuseTargetRow)
  }
  const targetWindow = args.target
  const targetWindowKey = targetWindow.windowKey
  const targetShare = resolveWindowShare(
    { display: auth.ws, windowKey: targetWindowKey },
    { ...auth.targetRead, owners: auth.owners, isLive: auth.isLive }
  )
  if (!targetShare.ok) {
    return refusedExplicitOpen(targetShare.reason)
  }
  if (!auth.targetRead.subscribed(targetWindowKey)) {
    return refusedExplicitOpen('stale_layout')
  }
  const targetDoc = ctx.ports.windows.getDocumentGeneration?.(targetWindowKey)
  if (!targetDoc || (args.expectedTargetDoc && targetDoc !== args.expectedTargetDoc)) {
    return refusedExplicitOpen('window_unavailable')
  }
  const targetMatches = matches.filter((entry) => entry.windowKey === targetWindowKey)
  const reusable = pickReusableMatch(targetMatches, auth.targetRead.layout)
  if (reusable) {
    if (signal?.aborted) {
      return refusedExplicitOpen('cancelled')
    }
    const promoted = await promoteExplicitOpenTabIfPreview(
      deps,
      auth,
      targetWindowKey,
      reusable.tab
    )
    if (!promoted.ok) {
      return promoted.unconfirmed
        ? { status: 'unknown', stage: 'commit', reason: 'unconfirmed' }
        : refusedExplicitOpen(promoted.reason)
    }
    const surviving = locateSurvivingTab(
      ctx,
      auth,
      targetWindowKey,
      reusable.tab.id,
      args.file,
      reusable.tab.kind
    )
    if (!surviving || ctx.ports.windows.getDocumentGeneration?.(targetWindowKey) !== targetDoc) {
      return { status: 'unknown', stage: 'commit', reason: 'unconfirmed' }
    }
    return {
      status: 'opened',
      windowKey: targetWindowKey,
      targetDoc,
      groupId: surviving.groupId,
      view: { tabId: surviving.tab.id, entityId: surviving.tab.entityId },
      kind: surviving.tab.kind,
      reused: true
    }
  }
  const ownerEmpty = targetShare.groups.length === 0
  if (ownerEmpty && !targetWindow.ownerEmpty) {
    return refusedExplicitOpen('owner_empty')
  }
  const targetGroupId = targetWindow.groupId
  if (!ownerEmpty && (!targetGroupId || !targetShare.groups.some((g) => g.id === targetGroupId))) {
    return refusedExplicitOpen('missing_group')
  }
  const layoutFile = buildLayoutEditorFile(args.file)
  const fileId = editorOpenFileId(auth.targetRead.layout, layoutFile)
  const tabId = randomUUID()
  const command: EditorOpen = {
    type: 'openEditorTab',
    workspace: auth.workspaceKey,
    tabId,
    fileId,
    contentType: 'editor',
    file: layoutFile,
    ...(!ownerEmpty && targetGroupId ? { groupId: targetGroupId } : {})
  }
  const localApply = (next: EditorOpen): Promise<LayoutApplyReply> =>
    applyClientLayoutCommand(deps, next, targetWindowKey, undefined)
  const route = resolveEditorRoute(
    deps,
    command,
    targetWindowKey,
    desktopAdmissionOf(auth, args.display),
    localApply,
    { allowColdWorkspace: auth.targetRead.isColdRemote }
  )
  const validateTarget = (): boolean =>
    !signal?.aborted &&
    ctx.ports.windows.getDocumentGeneration?.(targetWindowKey) === targetDoc &&
    Boolean(route?.validate())
  if (!route || !validateTarget()) {
    return refusedExplicitOpen(
      signal?.aborted
        ? 'cancelled'
        : ctx.ports.windows.getDocumentGeneration?.(targetWindowKey) !== targetDoc
          ? 'window_unavailable'
          : 'stale_layout'
    )
  }
  const reply = await admitEditorOpen(ctx, route.ws, route.command, targetWindowKey, route.apply, {
    policy: 'explicit',
    validate: validateTarget,
    paired: route.paired
  })
  if (isUnconfirmedApplyReply(reply)) {
    return { status: 'unknown', stage: 'commit', reason: 'unconfirmed' }
  }
  if (!reply.ok) {
    return refusedExplicitOpen(mapExplicitOpenLayoutRefusal(reply.code))
  }
  if (reply.result.editorDisposition === 'conflict') {
    const reused = reuseTargetRow?.()
    if (reused && !reused.ok) {
      return refusedExplicitOpen(reused.reason)
    }
    const fresh = verifyExplicitOpenAuthorization(deps, ctx, args, reused?.row)
    if (!fresh.ok) {
      return refusedExplicitOpen(fresh.reason)
    }
    const freshOthers = matchingFileTabs(
      fresh.auth.targetRead.layout,
      fresh.auth.ws,
      fresh.auth.hostId,
      args.file,
      fresh.auth.owners
    ).filter((entry) => entry.windowKey !== targetWindowKey)
    const primary = pickPreferredMatch(freshOthers, fresh.auth.targetRead.layout)
    return (
      (primary && buildConflictPayload(ctx, fresh.auth, primary, args.file.relativePath)) ??
      refusedExplicitOpen('conflict_changed')
    )
  }
  const surviving = locateSurvivingTab(
    ctx,
    auth,
    targetWindowKey,
    reply.result.tabId ?? tabId,
    args.file,
    'editor'
  )
  if (!surviving || ctx.ports.windows.getDocumentGeneration?.(targetWindowKey) !== targetDoc) {
    return { status: 'unknown', stage: 'commit', reason: 'unconfirmed' }
  }
  return {
    status: 'opened',
    windowKey: targetWindowKey,
    targetDoc,
    groupId: surviving.groupId,
    view: { tabId: surviving.tab.id, entityId: surviving.tab.entityId },
    kind: surviving.tab.kind,
    reused: false
  }
}

export function createExplicitOpenRunner(deps: SplitWorkspaceLayoutDeps): {
  list(args: ExplicitOpenFileListCoreArgs): ExplicitOpenFileListResult
  listAsync(
    args: ExplicitOpenFileListCoreArgs,
    signal?: AbortSignal
  ): Promise<ExplicitOpenFileListResult>
  commit(
    args: ExplicitOpenFileCommitCoreArgs,
    signal?: AbortSignal
  ): Promise<ExplicitOpenFileCommitResult>
  waitForPublished(
    args: ExplicitOpenFileWaitPublishedCoreArgs,
    signal?: AbortSignal
  ): Promise<ExplicitOpenFileWaitPublishedResult>
} {
  return {
    list: (args) =>
      listExplicitOpenFileWindows(deps, deps.ownership.groups.transferContext(), args),
    listAsync: (args, signal) =>
      listExplicitOpenFileWindowsAsync(deps, deps.ownership.groups.transferContext(), args, signal),
    commit: (args, signal) => {
      const { groups } = deps.ownership
      return commitExplicitOpenFile(deps, groups.transferContext(), args, signal).finally(() =>
        groups.noteLayoutCommitted()
      )
    },
    waitForPublished: (args, signal) =>
      waitExplicitOpenTargetPublished(deps, deps.ownership.groups.transferContext(), args, signal)
  }
}
