import type {
  ExplicitOpenFileCommitCoreArgs,
  ExplicitOpenFileCommitResult,
  ExplicitOpenRefusalReason
} from '../../../shared/window-ownership/window-open-file'
import { resolveWindowShare } from '../../../shared/window-ownership/window-placement'
import type { LayoutApplyReply } from '../../../shared/workspace-layout/workspace-layout-command-types'
import {
  applyClientLayoutCommand,
  type SplitWorkspaceLayoutDeps
} from './runtime-split-workspace-layout'
import {
  buildConflictPayload,
  locateSurvivingTab,
  pickPreferredMatch,
  type ExplicitOpenAuth,
  type MatchedFileTab
} from './window-explicit-file-open'
import { isUnconfirmedApplyReply, type GroupTransferContext } from './window-group-commit'
import { executeTabsMove } from './window-group-transfer'

export const refusedExplicitOpen = (
  reason: ExplicitOpenRefusalReason
): ExplicitOpenFileCommitResult => ({
  status: 'notExecuted',
  reason
})

export function mapExplicitOpenLayoutRefusal(code: string): ExplicitOpenRefusalReason {
  switch (code) {
    case 'window_not_owned':
      return 'no_share'
    case 'group_not_found':
      return 'missing_group'
    case 'group_set_changed':
    case 'host_not_owned':
      return 'stale_layout'
    case 'workspace_not_found':
      return 'layout_unavailable'
    default:
      return 'commit_failed'
  }
}

export async function promoteExplicitOpenTabIfPreview(
  deps: SplitWorkspaceLayoutDeps,
  auth: ExplicitOpenAuth,
  windowKey: string,
  tab: MatchedFileTab['tab']
): Promise<{ ok: true } | { ok: false; unconfirmed?: true; reason: ExplicitOpenRefusalReason }> {
  if (!tab.isPreview) {
    return { ok: true }
  }
  const cmd = { type: 'promotePreviewTab' as const, workspace: auth.workspaceKey, tabId: tab.id }
  const reply: LayoutApplyReply = auth.targetRead.environmentId
    ? ((await deps.remoteLayouts?.()?.applyDirect?.(auth.ws, cmd)) ?? {
        ok: false,
        code: 'host_not_owned'
      })
    : await applyClientLayoutCommand(deps, cmd, windowKey, undefined)
  if (reply.ok) {
    return { ok: true }
  }
  if (isUnconfirmedApplyReply(reply)) {
    return { ok: false, unconfirmed: true, reason: 'stale_layout' }
  }
  return { ok: false, reason: mapExplicitOpenLayoutRefusal(reply.code) }
}

export async function resolveExplicitOpenConflict(
  deps: SplitWorkspaceLayoutDeps,
  ctx: GroupTransferContext,
  args: ExplicitOpenFileCommitCoreArgs,
  auth: ExplicitOpenAuth,
  otherMatches: readonly MatchedFileTab[],
  signal?: AbortSignal
): Promise<ExplicitOpenFileCommitResult> {
  if (signal?.aborted) {
    return refusedExplicitOpen('cancelled')
  }
  const primary = pickPreferredMatch(otherMatches, auth.targetRead.layout)
  if (!primary) {
    return refusedExplicitOpen('missing_tab')
  }
  const conflict = buildConflictPayload(ctx, auth, primary, args.file.relativePath)
  if (!conflict) {
    return refusedExplicitOpen('missing_tab')
  }
  const { resolution, target } = args
  if (!resolution) {
    return conflict
  }
  if (
    resolution.conflictToken !== conflict.conflictToken ||
    resolution.holderWindowKey !== conflict.holderWindowKey ||
    resolution.holderDoc !== conflict.holderDoc ||
    resolution.primaryTab.tabId !== conflict.primaryTab.tabId ||
    resolution.primaryTab.entityId !== conflict.primaryTab.entityId ||
    resolution.primaryTab.kind !== conflict.primaryTab.kind
  ) {
    return refusedExplicitOpen('conflict_changed')
  }
  if (resolution.kind === 'reveal') {
    if (
      !auth.isLive(conflict.holderWindowKey) ||
      !auth.targetRead.subscribed(conflict.holderWindowKey) ||
      ctx.ports.windows.getDocumentGeneration?.(conflict.holderWindowKey) !== conflict.holderDoc
    ) {
      return refusedExplicitOpen('window_unavailable')
    }
    return {
      status: 'opened',
      windowKey: conflict.holderWindowKey,
      targetDoc: conflict.holderDoc,
      groupId: conflict.primaryTab.groupId,
      view: { tabId: conflict.primaryTab.tabId, entityId: conflict.primaryTab.entityId },
      kind: conflict.primaryTab.kind,
      reused: true
    }
  }
  if (target.kind === 'window') {
    const targetShare = resolveWindowShare(
      { display: auth.ws, windowKey: target.windowKey },
      { ...auth.targetRead, owners: auth.owners, isLive: auth.isLive }
    )
    if (!targetShare.ok) {
      return refusedExplicitOpen(targetShare.reason)
    }
    if (!auth.targetRead.subscribed(target.windowKey)) {
      return refusedExplicitOpen('stale_layout')
    }
    if (
      args.expectedTargetDoc &&
      ctx.ports.windows.getDocumentGeneration?.(target.windowKey) !== args.expectedTargetDoc
    ) {
      return refusedExplicitOpen('window_unavailable')
    }
    const targetGroupId = target.groupId
    if (targetGroupId && !targetShare.groups.some((group) => group.id === targetGroupId)) {
      return refusedExplicitOpen('missing_group')
    }
  } else if (auth.targetRow.isArchived) {
    return refusedExplicitOpen('workspace_archived')
  } else if (auth.targetRow.isFloating) {
    return refusedExplicitOpen('unsupported')
  }
  if (signal?.aborted) {
    return refusedExplicitOpen('cancelled')
  }
  const moved = await executeTabsMove(ctx, {
    hostId: auth.hostId,
    workspaceKey: auth.workspaceKey,
    tabIds: [conflict.primaryTab.tabId],
    target: target.kind === 'new-window' ? 'new-window' : { windowKey: target.windowKey },
    ...(target.kind === 'window' && target.groupId ? { targetGroupId: target.groupId } : {}),
    skipFocus: true,
    ...(args.budgetMs !== undefined ? { budgetMs: args.budgetMs } : {}),
    ...(signal ? { signal } : {}),
    opts: { cause: 'user' }
  })
  if (!moved.ok) {
    if ('unconfirmed' in moved && moved.unconfirmed === true) {
      return { status: 'unknown', stage: 'commit', reason: 'unconfirmed' }
    }
    if (signal?.aborted) {
      return refusedExplicitOpen('cancelled')
    }
    if (
      moved.code === 'busy' ||
      moved.code === 'workspace_archived' ||
      moved.code === 'host_outdated'
    ) {
      return refusedExplicitOpen(moved.code)
    }
    return refusedExplicitOpen(
      moved.code === 'target_failed' ? 'window_unavailable' : 'commit_failed'
    )
  }
  const surviving = locateSurvivingTab(
    ctx,
    auth,
    moved.windowKey,
    conflict.primaryTab.tabId,
    args.file,
    conflict.primaryTab.kind
  )
  const targetDoc = ctx.ports.windows.getDocumentGeneration?.(moved.windowKey)
  if (
    !surviving ||
    !targetDoc ||
    (target.kind === 'window' && args.expectedTargetDoc && targetDoc !== args.expectedTargetDoc)
  ) {
    return { status: 'unknown', stage: 'commit', reason: 'unconfirmed' }
  }
  const promoted = await promoteExplicitOpenTabIfPreview(deps, auth, moved.windowKey, surviving.tab)
  if (!promoted.ok) {
    // The move already committed; never tell the caller nothing executed.
    return { status: 'unknown', stage: 'commit', reason: 'unconfirmed' }
  }
  return {
    status: 'opened',
    windowKey: moved.windowKey,
    targetDoc,
    groupId: surviving.groupId,
    view: { tabId: surviving.tab.id, entityId: surviving.tab.entityId },
    kind: surviving.tab.kind,
    reused: true
  }
}
