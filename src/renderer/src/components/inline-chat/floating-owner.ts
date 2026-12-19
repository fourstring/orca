import { useLayoutEffect, useState } from 'react'
import {
  readEditorSelectionAgentOverlayState,
  subscribeEditorSelectionAgentOverlayState
} from '@/components/editor/agent-selection/editor-selection-agent-menu-state'
import { resolveEnclosingDialogContainer } from '@/components/editor/agent-selection/editor-surface-selection-readers'
import { resolveInlineChatRpcTarget } from '@/runtime/inline-chat/inline-chat-rpc-target'
import { useAppStore } from '@/store'
import { subscribeAppStoreKeys } from '@/store/use-app-store-keys'
import { selectWorktreeCreationSurfaceShown } from '@/lib/workspace/creation/worktree-creation-surface'
import type {
  InlineChatFloatingWindowState,
  InlineChatRememberedFileWindow
} from '@/store/slices/inline-chat/store-types'
import type { AppState } from '@/store/types'
import {
  selectDetectedWorktreesByRepo,
  selectFolderWorkspaces,
  selectWorktreesByRepo
} from '@/store/workspaces/catalog/workspace-record-fields'
import {
  focusedInlineChatEditor,
  hasInlineChatFile,
  isInlineChatFrontOwner
} from './drawer-floating-guard'
import { inlineChatBoundaryKey, inlineChatWorkspacePath } from './floating-workspace-path'

export {
  inlineChatBoundaryKey,
  inlineChatOperationId,
  inlineChatWorkspacePath,
  isInlineChatCurrent
} from './floating-workspace-path'

type FloatingOwner = NonNullable<InlineChatRememberedFileWindow['rememberedOwner']> & {
  win: InlineChatFloatingWindowState
  portal: HTMLElement | null
  generation: number
}

function observePortalRemoval(portal: HTMLElement, current: () => FloatingOwner | null) {
  const observer = new MutationObserver(() => {
    if (current()?.portal === portal && !portal.isConnected) {
      useAppStore.getState().closeInlineChatFloatingWindow()
    }
  })
  for (let parent = portal.parentNode; parent; parent = parent.parentNode) {
    observer.observe(parent, { childList: true })
  }
  return () => observer.disconnect()
}

export function useInlineChatFloatingOwner(): FloatingOwner | null {
  const [owner, setOwner] = useState<FloatingOwner | null>(null)
  useLayoutEffect(() => {
    let active: FloatingOwner | null = null
    let generation = 0
    let stopWatchingPortal: (() => void) | null = null
    let offer = readEditorSelectionAgentOverlayState().offer
    const stopOffers = subscribeEditorSelectionAgentOverlayState(() => {
      const next = readEditorSelectionAgentOverlayState().offer
      if (next) {
        offer = next
      } else {
        const cleared = offer
        queueMicrotask(() => {
          if (offer === cleared) {
            offer = null
          }
        })
      }
    })
    const reconcile = (state: AppState, previous?: AppState): void => {
      const win = state.inlineChatFloatingWindow
      const hidden = state.inlineChatHiddenByFileId
      if (!win && !active && !Object.keys(hidden).length) {
        return
      }
      if (
        previous &&
        win === previous.inlineChatFloatingWindow &&
        hidden === previous.inlineChatHiddenByFileId &&
        state.openFiles === previous.openFiles &&
        state.activeFileId === previous.activeFileId &&
        state.activeTabType === previous.activeTabType &&
        state.activeView === previous.activeView &&
        state.activePendingCreationId === previous.activePendingCreationId &&
        state.pendingWorktreeCreations === previous.pendingWorktreeCreations &&
        state.activeWorktreeId === previous.activeWorktreeId &&
        state.activeWorkspaceKey === previous.activeWorkspaceKey &&
        state.activeWorkspaceExecutionHostId === previous.activeWorkspaceExecutionHostId &&
        state.activeGroupIdByWorktree === previous.activeGroupIdByWorktree &&
        state.groupsByWorktree === previous.groupsByWorktree &&
        state.unifiedTabsByWorktree === previous.unifiedTabsByWorktree &&
        state.runtimeEnvironments === previous.runtimeEnvironments &&
        state.repos === previous.repos &&
        selectWorktreesByRepo(state) === selectWorktreesByRepo(previous) &&
        selectFolderWorkspaces(state) === selectFolderWorkspaces(previous) &&
        selectDetectedWorktreesByRepo(state) === selectDetectedWorktreesByRepo(previous)
      ) {
        return
      }
      if (
        state.openFiles !== previous?.openFiles ||
        state.unifiedTabsByWorktree !== previous?.unifiedTabsByWorktree ||
        hidden !== previous?.inlineChatHiddenByFileId
      ) {
        for (const [fileId, remembered] of Object.entries(hidden)) {
          if (!hasInlineChatFile(state, fileId, remembered)) {
            state.clearInlineChatFileMemory(fileId)
            return
          }
        }
      }
      const front = focusedInlineChatEditor(state)
      if (!win) {
        if (active) {
          active = null
          stopWatchingPortal?.()
          stopWatchingPortal = null
          setOwner(null)
        }
        const fileId = front?.fileId
        const remembered = fileId ? hidden[fileId] : null
        if (fileId && remembered && isInlineChatFrontOwner(front, remembered, fileId)) {
          state.restoreInlineChatFloatingWindowForFile(fileId)
        }
        return
      }
      if (win.fileId && !hasInlineChatFile(state, win.fileId, win)) {
        state.clearInlineChatFileMemory(win.fileId)
        return
      }
      const sameOwner =
        active &&
        active.win.fileId === win.fileId &&
        active.win.worktree === win.worktree &&
        active.win.hostId === win.hostId
      const openingDraft =
        win.mode === 'draft' && (active?.win.mode !== 'draft' || active.win.draftId !== win.draftId)
      const selection =
        openingDraft &&
        offer?.inlineChat?.hostId === win.hostId &&
        (offer.sourceWorktreeId === win.worktreeId || !win.fileId)
          ? offer
          : null
      const restored = win.fileId && previous?.inlineChatHiddenByFileId[win.fileId]
      const portal = selection
        ? (selection.portalContainer ?? resolveEnclosingDialogContainer(selection.contextElement))
        : sameOwner && active
          ? active.portal
          : !restored &&
              openingDraft &&
              document.activeElement?.closest('.monaco-editor, .ProseMirror, .markdown-preview')
            ? resolveEnclosingDialogContainer(document.activeElement)
            : null
      if (portal && (!portal.isConnected || portal.dataset.state === 'closed')) {
        state.closeInlineChatFloatingWindow()
        return
      }
      if ((portal || !win.fileId) && selectWorktreeCreationSurfaceShown(state)) {
        state.closeInlineChatFloatingWindow()
        return
      }
      if (
        (portal || !win.fileId) &&
        sameOwner &&
        previous &&
        (previous.activeWorktreeId !== state.activeWorktreeId ||
          previous.activeView !== state.activeView ||
          previous.activeWorkspaceKey !== state.activeWorkspaceKey ||
          previous.activeWorkspaceExecutionHostId !== state.activeWorkspaceExecutionHostId ||
          focusedInlineChatEditor(previous)?.tabId !== front?.tabId)
      ) {
        state.closeInlineChatFloatingWindow()
        return
      }
      if (
        !portal &&
        win.fileId &&
        (!isInlineChatFrontOwner(front, win, win.fileId) ||
          (sameOwner && active?.editorTabId && active.editorTabId !== front?.tabId) ||
          (sameOwner && active?.tabWorkspaceId && active.tabWorkspaceId !== front?.workspace))
      ) {
        const remembered =
          sameOwner && active
            ? {
                editorTabId: active.editorTabId,
                ...(active.tabWorkspaceId ? { tabWorkspaceId: active.tabWorkspaceId } : {}),
                path: active.path,
                pairingRevision: active.pairingRevision
              }
            : undefined
        state.hideInlineChatFloatingWindowForFile(win.fileId, remembered)
        return
      }
      const target = resolveInlineChatRpcTarget(win.hostId)
      const environment =
        target?.kind === 'environment'
          ? state.runtimeEnvironments.find((entry) => entry.id === target.environmentId)
          : null
      const pairingRevision = environment?.pairingRevision ?? environment?.createdAt
      const path = inlineChatWorkspacePath(state, win)
      if (
        !path ||
        (win.rememberedOwner &&
          (win.rememberedOwner.path !== path ||
            win.rememberedOwner.pairingRevision !== pairingRevision)) ||
        (target?.kind === 'environment' && !environment) ||
        (sameOwner &&
          active &&
          (active.pairingRevision !== pairingRevision || active.path !== path))
      ) {
        state.closeInlineChatFloatingWindow()
        return
      }
      if (active?.win !== win || active.portal !== portal) {
        if (portal !== active?.portal) {
          stopWatchingPortal?.()
          stopWatchingPortal = portal && observePortalRemoval(portal, () => active)
        }
        if (
          !active ||
          active.portal !== portal ||
          inlineChatBoundaryKey(active.win) !== inlineChatBoundaryKey(win) ||
          active.win.fileId !== win.fileId
        ) {
          generation += 1
        }
        active = {
          generation,
          win,
          path,
          portal,
          pairingRevision,
          editorTabId: win.fileId && !portal ? front?.tabId : undefined,
          tabWorkspaceId:
            win.fileId && !portal && front?.workspace !== win.worktreeId
              ? front?.workspace
              : undefined
        }
        setOwner(active)
      }
    }
    let previousState = useAppStore.getState()
    const unsubscribe = subscribeAppStoreKeys(
      [
        'inlineChatFloatingWindow',
        'inlineChatHiddenByFileId',
        'openFiles',
        'activeFileId',
        'activeTabType',
        'activeView',
        'activePendingCreationId',
        'pendingWorktreeCreations',
        'activeWorktreeId',
        'activeWorkspaceKey',
        'activeWorkspaceExecutionHostId',
        'activeGroupIdByWorktree',
        'groupsByWorktree',
        'unifiedTabsByWorktree',
        'runtimeEnvironments',
        'repos',
        'worktreesByRepo',
        'folderWorkspaces',
        'detectedWorktreesByRepo'
      ],
      () => {
        const next = useAppStore.getState()
        const previous = previousState
        previousState = next
        reconcile(next, previous)
      }
    )
    reconcile(previousState)
    return () => {
      stopOffers()
      stopWatchingPortal?.()
      unsubscribe()
    }
  }, [])
  return owner
}
