import { cancelPendingSimulatorPaneShutdown } from '@/lib/simulator/tabs/simulator-pane-shutdown-timers'
import { useAppStore } from '@/store/index'
import {
  editorIntentsUnsettled,
  type EditorReleaseScope
} from '@/store/slices/editor/tabs/editor-preview-protection'
import {
  cancelEditorDeparture,
  hasUnconfirmedDirtyEditorInWindow,
  recordEditorDeparture,
  settleEditorDeparture
} from './editor-release-scope'
import { flushReleaseDrafts } from './window-ownership-release-flush'
import { canCloseWithIsolatedDrafts } from '../workspace-layout/frames/editor-draft-quarantine'
import { captureTabViewStateSnapshots } from '@/components/editor/view-state-handoff/tab-view-state-capture'
import {
  receiveTabViewStateHandoff,
  resetTabViewStateHandoffStore
} from '@/components/editor/view-state-handoff/tab-view-state-handoff-store'
import type { WorkspaceIdentity } from '../../../../shared/window-ownership/window-claims'
import { getWorktreeIdFromHostIdentity } from '../../../../shared/worktree/host-qualified-identity'
import {
  abortOwnershipReleaseHold,
  beginOwnershipReleaseHold,
  clearOwnershipReleaseHoldForPty,
  clearOwnershipReleaseHoldsForWorkspaces,
  clearPendingOwnershipHeldInputAcks,
  setOwnershipReleasePostReplyDrain,
  settleOwnershipHeldInputAck,
  takeOwnershipHeldInput
} from './pty-ownership-release-hold'
import { optionalLatin1Arg } from '../../../../shared/terminal/input/terminal-binary-input'

// Bound renderer flush inside main's 1 s quiesce timeout so ownership:released still delivers heldInput.
export const RENDERER_DRAFT_FLUSH_BUDGET_MS = 850

const releasingWorkspacesByTransferId = new Map<string, Set<WorkspaceIdentity>>()

export function isWorkspaceReleasingInThisWindow(workspace: WorkspaceIdentity): boolean {
  for (const workspaces of releasingWorkspacesByTransferId.values()) {
    if (workspaces.has(workspace)) {
      return true
    }
  }
  return false
}

type ReleaseScope = Omit<EditorReleaseScope, 'keys'>

function isGroupScopedRelease(scope: ReleaseScope): boolean {
  return (scope.groupIds?.length ?? 0) > 0 || (scope.tabIds?.length ?? 0) > 0
}

/** Terminal tab ids of the moving groups or tabs; null when the whole workspace moves. */
function terminalTabIdsInScope(wsKey: string, scope: ReleaseScope): ReadonlySet<string> | null {
  if (!isGroupScopedRelease(scope)) {
    return null
  }
  const groupIds = new Set(scope.groupIds ?? [])
  const tabIds = new Set(scope.tabIds ?? [])
  const terminalTabIds = new Set<string>()
  for (const tab of useAppStore.getState().unifiedTabsByWorktree[wsKey] ?? []) {
    if (tab.contentType === 'terminal' && (groupIds.has(tab.groupId) || tabIds.has(tab.id))) {
      terminalTabIds.add(tab.entityId)
    }
  }
  return terminalTabIds
}

function collectPtyWorkspaceMap(
  workspaceKeys: ReadonlySet<string>,
  scope: ReleaseScope = {}
): Map<string, string> {
  const state = useAppStore.getState()
  const workspaceByPtyId = new Map<string, string>()
  for (const wsKey of workspaceKeys) {
    const inScope = terminalTabIdsInScope(wsKey, scope)
    const tabs = state.tabsByWorktree[wsKey] ?? []
    for (const tab of tabs) {
      if (inScope && !inScope.has(tab.id)) {
        continue
      }
      if (tab.ptyId) {
        workspaceByPtyId.set(tab.ptyId, wsKey)
      }
      const layout = state.terminalLayoutsByTabId[tab.id]
      if (layout?.ptyIdsByLeafId) {
        for (const ptyId of Object.values(layout.ptyIdsByLeafId)) {
          if (ptyId) {
            workspaceByPtyId.set(ptyId, wsKey)
          }
        }
      }
    }
  }
  return workspaceByPtyId
}

function waitWithBudget(
  work: Promise<unknown>,
  budgetMs: number,
  onExpired: () => void
): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      onExpired()
      resolve()
    }, budgetMs)
    const done = (): void => {
      clearTimeout(timer)
      resolve()
    }
    void work.then(done, done)
  })
}

/**
 * Renderer side of the §4.2 quiesce handshake: hold pty:write for departing workspaces,
 * flush pending drafts and session view patches (bounded within 1 s, no prompt), then reply ownership:released.
 */
export function installWindowOwnershipReleaseListener(deps: {
  readonly flushPendingSessionWrite: () => Promise<void>
  readonly flushBudgetMs?: number
}): () => void {
  const ownership = window.api.ownership
  if (!ownership) {
    return () => {}
  }
  const budgetMs = deps.flushBudgetMs ?? RENDERER_DRAFT_FLUSH_BUDGET_MS
  const releasing = new Set<string>()

  setOwnershipReleasePostReplyDrain((transferId, heldInput) => {
    ownership.replyReleased({ transferId, heldInput })
  })
  const unsubViewStateHandoff = ownership.onViewStateHandoff?.((handoff) => {
    receiveTabViewStateHandoff(handoff)
  })

  const unsubRelease = ownership.onRelease((request) => {
    if (request.windowClose === 'check' || request.windowClose === 'check-unclaimed') {
      const replyCheck = () =>
        ownership.replyReleased({
          transferId: request.transferId,
          heldInput: {},
          flushIncomplete:
            !canCloseWithIsolatedDrafts() ||
            (request.windowClose === 'check-unclaimed' &&
              hasUnconfirmedDirtyEditorInWindow(useAppStore.getState()))
        })
      if (request.windowClose === 'check-unclaimed') {
        queueMicrotask(replyCheck)
      } else {
        replyCheck()
      }
      return
    }
    releasing.add(request.transferId)
    // A group release keeps the workspace here, so agent launches for it must not wait on this move.
    if (!isGroupScopedRelease(request)) {
      releasingWorkspacesByTransferId.set(request.transferId, new Set(request.workspaces))
    }
    const workspaceKeys = new Set(
      request.workspaces.map((ws) => (ws.includes('|') ? getWorktreeIdFromHostIdentity(ws) : ws))
    )
    // Only the moving groups' terminals stop forwarding keys; the rest of the workspace stays live.
    const workspaceByPtyId = collectPtyWorkspaceMap(workspaceKeys, request)
    beginOwnershipReleaseHold(request.transferId, workspaceByPtyId.keys(), workspaceByPtyId)

    const scope = { keys: workspaceKeys, tabIds: request.tabIds, groupIds: request.groupIds }
    const { transferId } = request
    const flush = flushReleaseDrafts(
      scope,
      request.workspaces,
      transferId,
      budgetMs,
      deps.flushPendingSessionWrite
    )

    let flushIncomplete = false
    const draining = flush.promise
    void waitWithBudget(draining, budgetMs, () => {
      const stillPending = flush.pendingLabels()
      if (stillPending.length > 0) {
        flushIncomplete = true
        console.warn(
          `[window-ownership] release flush exceeded ${budgetMs}ms budget with pending work: ${stillPending.join(', ')}`
        )
      }
    }).finally(() => {
      flushIncomplete =
        !releasing.delete(transferId) ||
        (request.windowClose === 'release' && !canCloseWithIsolatedDrafts()) ||
        flushIncomplete ||
        flush.hasFailed() ||
        editorIntentsUnsettled(scope) ||
        !recordEditorDeparture(useAppStore.getState(), scope, transferId)
      if (flushIncomplete) {
        cancelEditorDeparture(transferId)
      }
      let views: ReturnType<typeof captureTabViewStateSnapshots> = []
      if (!flushIncomplete) {
        try {
          views = captureTabViewStateSnapshots(useAppStore.getState(), scope, request.workspaces)
        } catch {
          views = []
        }
      }
      const heldInput = takeOwnershipHeldInput(transferId)
      ownership.replyReleased({
        transferId,
        heldInput,
        ...(flushIncomplete ? { flushIncomplete: true } : {}),
        ...(views.length > 0 ? { views } : {})
      })
    })
  })

  const replayAbortedPtyHold = (transferId: string): void => {
    abortOwnershipReleaseHold(transferId, (ptyId, segment) =>
      segment.ackId !== undefined
        ? window.api.pty.writeAccepted(
            ptyId,
            segment.data,
            segment.inputKind,
            segment.encoding === 'latin1' ? { encoding: 'latin1' } : undefined
          )
        : window.api.pty.write(
            ptyId,
            segment.data,
            segment.inputKind,
            ...optionalLatin1Arg(segment.encoding)
          )
    )
  }

  const unsubAborted = ownership.onReleaseAborted(({ transferId }) => {
    releasing.delete(transferId)
    cancelEditorDeparture(transferId)
    releasingWorkspacesByTransferId.delete(transferId)
    replayAbortedPtyHold(transferId)
  })

  const unsubSettled = ownership.onReleaseSettled?.((notice) => {
    releasing.delete(notice.transferId)
    if (notice.outcome !== 'committed') {
      releasingWorkspacesByTransferId.delete(notice.transferId)
      replayAbortedPtyHold(notice.transferId)
    }
    settleEditorDeparture(notice, useAppStore.getState())
  })

  const unsubHeldInputSettled = ownership.onHeldInputSettled?.(({ ackId, accepted }) => {
    settleOwnershipHeldInputAck(ackId, accepted)
  })

  // Clear and drain any lingering release holds when a move commits, even if removed already emptied tabs (R1).
  const unsubMoved = ownership.onMoved?.((notice) => {
    if (notice.fromWindowKey === notice.toWindowKey) {
      return
    }
    for (const [transferId, workspaces] of releasingWorkspacesByTransferId) {
      for (const ws of notice.workspaces) {
        workspaces.delete(ws)
      }
      if (workspaces.size === 0) {
        releasingWorkspacesByTransferId.delete(transferId)
      }
    }
    const workspaceKeys = new Set(
      notice.workspaces.map((ws) => (ws.includes('|') ? getWorktreeIdFromHostIdentity(ws) : ws))
    )
    for (const wsKey of workspaceKeys) {
      cancelPendingSimulatorPaneShutdown(wsKey)
    }
    clearOwnershipReleaseHoldsForWorkspaces(workspaceKeys, { drainRemaining: true })
    for (const ptyId of collectPtyWorkspaceMap(workspaceKeys).keys()) {
      clearOwnershipReleaseHoldForPty(ptyId, { drainRemaining: true })
    }
  })

  return () => {
    releasingWorkspacesByTransferId.clear()
    releasing.clear()
    cancelEditorDeparture()
    setOwnershipReleasePostReplyDrain(null)
    clearPendingOwnershipHeldInputAcks()
    resetTabViewStateHandoffStore()
    unsubViewStateHandoff?.()
    unsubRelease()
    unsubAborted()
    unsubSettled?.()
    unsubHeldInputSettled?.()
    unsubMoved?.()
  }
}
