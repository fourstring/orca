import { randomUUID } from 'node:crypto'
import { assignWindowClaim } from '../../../shared/window-ownership/window-claim-mutations'
import type { WindowClaims } from '../../../shared/window-ownership/window-claims'
import type {
  ExplicitOpenFileCommitCoreArgs,
  ExplicitOpenFileCommitResult,
  ExplicitOpenRefusalReason
} from '../../../shared/window-ownership/window-open-file'
import { editorOpenFileId } from '../../../shared/workspace-layout/editor-tabs/workspace-layout-editor-open-file-id'
import type { SplitWorkspaceLayoutDeps } from './runtime-split-workspace-layout'
import type { EditorOpen } from './window-editor-admission'
import {
  buildConflictPayload,
  buildLayoutEditorFile,
  locateSurvivingTab,
  matchingFileTabs,
  pickPreferredMatch,
  verifyExplicitOpenAuthorization,
  type ExplicitOpenAuth
} from './window-explicit-file-open'
import { emptyHeldInput } from './window-group-atomic-release'
import { waitWithAbortSignal } from './window-explicit-file-open-published'
import type { ReusablePairedTargetRow } from './window-explicit-open-paired-root'
import {
  groupClaim,
  noClaimChange,
  runCommit,
  type GroupTransferContext
} from './window-group-commit'
import { groupOfTab } from './window-group-ownership'

const refused = (reason: ExplicitOpenRefusalReason): ExplicitOpenFileCommitResult => ({
  status: 'notExecuted',
  reason
})

/** Open a brand-new file directly in a new tab window without ever drawing a temporary tab in source. */
export async function openNewFileInNewWindow(
  deps: SplitWorkspaceLayoutDeps,
  ctx: GroupTransferContext,
  args: ExplicitOpenFileCommitCoreArgs,
  initialAuth: ExplicitOpenAuth,
  signal?: AbortSignal,
  reuseTargetRow?: ReusablePairedTargetRow
): Promise<ExplicitOpenFileCommitResult> {
  const { state, ports } = ctx
  const { ws, hostId, workspaceKey, targetRow } = initialAuth
  const deadline = Date.now() + (args.budgetMs ?? ctx.targetReadyTimeoutMs)
  const remaining = (): number => Math.max(0, deadline - Date.now())
  if (signal?.aborted) {
    return refused('cancelled')
  }
  if (targetRow.isArchived) {
    return refused('workspace_archived')
  }
  if (targetRow.isFloating || ports.layout.isOutdatedHost?.(hostId)) {
    return refused(ports.layout.isOutdatedHost?.(hostId) ? 'host_outdated' : 'unsupported')
  }
  const newWindowKey = randomUUID()
  const placeholderGroupId = randomUUID()
  const opened = await Promise.resolve(
    ports.windows.openWindow({
      kind: 'tab',
      windowKey: newWindowKey,
      primaryClaim: groupClaim(hostId, workspaceKey, placeholderGroupId)
    })
  )
  if (!opened) {
    return refused('window_unavailable')
  }
  const destroyIdleWindow = (): void => {
    // Only reclaim the window created by this attempt if it still holds no claims.
    if (!state.claimsByWindow.has(newWindowKey)) {
      ports.windows.destroyWindow(newWindowKey)
    }
  }
  if (signal?.aborted || remaining() <= 0) {
    destroyIdleWindow()
    return refused(signal?.aborted ? 'cancelled' : 'timeout')
  }
  let ready = ports.windows.isReady(newWindowKey)
  if (!ready) {
    const waitTimeout = Math.min(ctx.targetReadyTimeoutMs, remaining())
    ready = await waitWithAbortSignal(
      () => ports.windows.waitUntilReady(newWindowKey, waitTimeout),
      signal
    )
  }
  if (signal?.aborted || remaining() <= 0) {
    destroyIdleWindow()
    return refused(signal?.aborted ? 'cancelled' : 'timeout')
  }
  if (!ready || !ports.windows.isLive(newWindowKey) || state.closingWindows.has(newWindowKey)) {
    destroyIdleWindow()
    return refused('window_unavailable')
  }
  while (state.isTransferring(ws)) {
    if (
      remaining() <= 0 ||
      !(await waitWithAbortSignal(() => state.waitForLayoutWrite(ws), signal))
    ) {
      destroyIdleWindow()
      return refused(signal?.aborted ? 'cancelled' : remaining() <= 0 ? 'timeout' : 'stale_layout')
    }
  }
  const reused = reuseTargetRow?.()
  if (reused && !reused.ok) {
    destroyIdleWindow()
    return refused(reused.reason)
  }
  const recheck = verifyExplicitOpenAuthorization(deps, ctx, args, reused?.row)
  if (!recheck.ok) {
    destroyIdleWindow()
    return refused(recheck.reason)
  }
  const auth = recheck.auth
  if (auth.targetRow.isArchived) {
    destroyIdleWindow()
    return refused('workspace_archived')
  }
  const newWindowDoc = ports.windows.getDocumentGeneration?.(newWindowKey)
  if (!newWindowDoc) {
    destroyIdleWindow()
    return refused('window_unavailable')
  }
  const nowMatches = matchingFileTabs(auth.targetRead.layout, ws, hostId, args.file, auth.owners)
  if (nowMatches.length > 0) {
    destroyIdleWindow()
    const primary = pickPreferredMatch(nowMatches, auth.targetRead.layout)
    return (
      (primary && buildConflictPayload(ctx, auth, primary, args.file.relativePath)) ??
      refused('conflict_changed')
    )
  }
  if (signal?.aborted || remaining() <= 0) {
    destroyIdleWindow()
    return refused(signal?.aborted ? 'cancelled' : 'timeout')
  }
  const layoutFile = buildLayoutEditorFile(args.file)
  const fileId = editorOpenFileId(auth.targetRead.layout, layoutFile)
  const tabId = randomUUID()
  const anchorGroupId = auth.targetRead.layout.groups[0]?.id
  const command: EditorOpen = {
    type: 'openEditorTab',
    workspace: workspaceKey,
    tabId,
    fileId,
    contentType: 'editor',
    file: layoutFile,
    groupId: placeholderGroupId,
    ...(anchorGroupId ? { split: { besideGroupId: anchorGroupId, direction: 'right' } } : {})
  }
  let claimedGroupId: string | undefined
  let claimedTabId: string = tabId
  state.lockWorkspaces([ws])
  try {
    const committed = await runCommit(
      ctx,
      ws,
      command,
      (current: readonly WindowClaims[], result) => {
        const written = state.readWorkspace(ws)
        claimedTabId = result?.tabId ?? tabId
        claimedGroupId = (written && groupOfTab(written, claimedTabId)) ?? result?.groupId
        return claimedGroupId
          ? assignWindowClaim(
              current,
              newWindowKey,
              groupClaim(hostId, workspaceKey, claimedGroupId)
            )
          : noClaimChange(current)
      },
      emptyHeldInput(),
      'claim',
      {
        liveTarget: newWindowKey,
        beforeCommit: () => {
          const written = state.readWorkspace(ws)
          const localValid =
            Boolean(auth.targetRead.environmentId) ||
            (!signal?.aborted &&
              ports.windows.getDocumentGeneration?.(newWindowKey) === newWindowDoc)
          return Boolean(localValid && written && groupOfTab(written, tabId))
        },
        targetView: () =>
          claimedGroupId
            ? {
                windowKey: newWindowKey,
                view: {
                  activeWorkspace: { hostId, workspaceKey },
                  activeRepoId: null,
                  split: {
                    activeGroupId: claimedGroupId,
                    activeTabId: claimedTabId,
                    activeTabType: 'editor',
                    activeFileId: fileId,
                    activeBrowserTabId: null
                  }
                }
              }
            : undefined
      }
    )
    if (!committed.ok) {
      if (committed.unconfirmed) {
        return { status: 'unknown', stage: 'commit', reason: 'unconfirmed' }
      }
      destroyIdleWindow()
      return refused(committed.code === 'target_failed' ? 'window_unavailable' : 'commit_failed')
    }
  } finally {
    state.unlockWorkspaces([ws])
  }
  const surviving = locateSurvivingTab(ctx, auth, newWindowKey, claimedTabId, args.file, 'editor')
  if (!surviving || ports.windows.getDocumentGeneration?.(newWindowKey) !== newWindowDoc) {
    return { status: 'unknown', stage: 'commit', reason: 'unconfirmed' }
  }
  return {
    status: 'opened',
    windowKey: newWindowKey,
    targetDoc: newWindowDoc,
    groupId: surviving.groupId,
    view: { tabId: surviving.tab.id, entityId: surviving.tab.entityId },
    kind: surviving.tab.kind,
    reused: false
  }
}
