import { createNewTerminalTab } from '@/components/terminal/tab-lifecycle/terminal-tab-create'
import { translate } from '@/i18n/i18n'
import { openFileInBrowserTab } from '@/lib/browser/documents/file-preview'
import { openWorkspaceBrowserTab } from '@/lib/browser/workspace/workspace-browser-tab-open'
import { openWorkspacePortInBrowser } from '@/lib/workspace-ports/workspace-port-actions'
import { activateWorktreeFromSidebar } from '@/lib/workspace/activation/sidebar-worktree-activation'
import { useAppStore } from '@/store/index'
import { PENDING_DETACHED_RIGHT_SIDEBAR_WINDOW_ID } from '@/store/slices/right-sidebar/right-sidebar-dock-mode'
import {
  ensurePrimaryTerminalViewAndWorkspace,
  executePrimaryLaunchAgentPrompt,
  executePrimaryLaunchAgentSessionContinuation,
  executePrimaryLaunchSourceControlAgent,
  executePrimaryStartFixChecksAgent
} from './right-sidebar-agent-primary-handlers'
import {
  executePrimaryOpenBotAutomation,
  executePrimaryRevealBotChat,
  executePrimaryRevealOrchestrationWorker
} from './right-sidebar-bot-primary-handlers'
import * as parsers from './right-sidebar-delegation-payload-parsers'
import type {
  OpenFileInPrimaryBrowserResult,
  OpenWorkspacePortInPrimaryBrowserResult,
  OpenWorkspaceUrlInPrimaryBrowserResult,
  PrimaryDelegationActionResult,
  VaultJumpToOriginalPaneResult
} from './right-sidebar-delegation-types'
import {
  executePrimaryVaultJumpToOriginalPane,
  executePrimaryVaultResumeSession
} from './right-sidebar-vault-primary-handlers'
import {
  executePrimaryBatchDeleteWorktrees,
  executePrimaryDeleteWorktree
} from './right-sidebar-worktree-delete-primary-handlers'
import type { WindowBusRpcHandlerMap } from './window-bus-client'
import { useWindowTopologyStore, type WindowTopologyState } from './window-topology-store'

const COLD_START_RESTORE_SETTLE_MS = 350

export function startPrimaryRightSidebarDockModeSync(): () => void {
  let pendingRestoreTimer: ReturnType<typeof globalThis.setTimeout> | null = null
  let stopLoadWait: (() => void) | null = null

  const clearPendingRestoreCheck = (): void => {
    if (pendingRestoreTimer !== null) {
      globalThis.clearTimeout(pendingRestoreTimer)
      pendingRestoreTimer = null
    }
    stopLoadWait?.()
    stopLoadWait = null
  }

  const schedulePendingRestoreSettle = (): void => {
    if (pendingRestoreTimer !== null || stopLoadWait !== null) {
      return
    }
    const armTimer = (): void => {
      stopLoadWait = null
      pendingRestoreTimer = globalThis.setTimeout(() => {
        pendingRestoreTimer = null
        useWindowTopologyStore.getState().markColdStartRestoreSettled()
        useAppStore.getState().reconcileRightSidebarDockModeWithTopology()
      }, COLD_START_RESTORE_SETTLE_MS)
    }
    if (
      typeof window !== 'undefined' &&
      typeof document !== 'undefined' &&
      document.readyState !== 'complete'
    ) {
      const onLoaded = (): void => armTimer()
      window.addEventListener('load', onLoaded, { once: true })
      stopLoadWait = () => window.removeEventListener('load', onLoaded)
      return
    }
    armTimer()
  }

  const reconcileWithTopology = (topology: WindowTopologyState): void => {
    const entry = topology.detachedWindowBySurfaceKind['right-sidebar']
    const store = useAppStore.getState()
    if (entry) {
      clearPendingRestoreCheck()
      useWindowTopologyStore.getState().markColdStartRestoreSettled()
      store.reconcileRightSidebarDockModeWithTopology()
      return
    }
    const mode = store.rightSidebarDockMode
    if (mode.kind !== 'detached') {
      if (topology.hasSnapshot) {
        schedulePendingRestoreSettle()
      }
      return
    }
    if (mode.windowId !== PENDING_DETACHED_RIGHT_SIDEBAR_WINDOW_ID) {
      clearPendingRestoreCheck()
      store.reconcileRightSidebarDockModeWithTopology()
      return
    }
    // Always arm bounded cold-start fallback even if initial getSnapshot RPC has not yet answered.
    schedulePendingRestoreSettle()
  }

  reconcileWithTopology(useWindowTopologyStore.getState())
  const stopTopology = useWindowTopologyStore.subscribe(reconcileWithTopology)

  let active = true
  if (typeof window !== 'undefined' && typeof window.api?.ui?.get === 'function') {
    void Promise.resolve(window.api.ui.get())
      .then((ui) => {
        if (active && ui) {
          useAppStore.getState().reconcileRightSidebarDockModeWithPersistedUI(ui)
          reconcileWithTopology(useWindowTopologyStore.getState())
        }
      })
      .catch(() => undefined)
  }

  const stopUiState =
    typeof window !== 'undefined' && typeof window.api?.ui?.onStateChanged === 'function'
      ? window.api.ui.onStateChanged((ui) => {
          if (active && ui) {
            useAppStore.getState().reconcileRightSidebarDockModeWithPersistedUI(ui)
            reconcileWithTopology(useWindowTopologyStore.getState())
          }
        })
      : undefined

  return () => {
    active = false
    clearPendingRestoreCheck()
    stopUiState?.()
    stopTopology()
  }
}

export const RIGHT_SIDEBAR_PRIMARY_DELEGATION_HANDLERS: WindowBusRpcHandlerMap = {
  openFileInBrowser: (raw: unknown): OpenFileInPrimaryBrowserResult => {
    const req = parsers.parseOpenFileInBrowserRequest(raw)
    if (!req) {
      return { ok: false, message: parsers.invalidDelegationPayloadMessage() }
    }
    const targetWorkspace = req.placementWorkspaceId ?? req.worktreeId
    if (
      !parsers.isKnownPrimaryWorkspace(
        useAppStore.getState(),
        targetWorkspace,
        req.fileExecutionHostId
      )
    ) {
      return { ok: false, message: parsers.unavailablePrimaryWorkspaceMessage() }
    }
    ensurePrimaryTerminalViewAndWorkspace(targetWorkspace, req.fileExecutionHostId)
    const plan = openFileInBrowserTab({
      filePath: req.filePath,
      worktreeId: req.worktreeId,
      ...(req.placementWorkspaceId ? { placementWorkspaceId: req.placementWorkspaceId } : {}),
      ...(req.fileExecutionHostId ? { fileExecutionHostId: req.fileExecutionHostId } : {})
    })
    return plan.status === 'unsupported' ? { ok: false, message: plan.message } : { ok: true }
  },
  openWorkspaceUrlInBrowser: async (
    raw: unknown
  ): Promise<OpenWorkspaceUrlInPrimaryBrowserResult> => {
    const req = parsers.parseOpenWorkspaceUrlInBrowserRequest(raw)
    if (!req) {
      return { ok: false, message: parsers.invalidDelegationPayloadMessage() }
    }
    if (!parsers.isKnownPrimaryWorkspace(useAppStore.getState(), req.workspaceId)) {
      return { ok: false, message: parsers.unavailablePrimaryWorkspaceMessage() }
    }
    ensurePrimaryTerminalViewAndWorkspace(req.workspaceId)
    try {
      await openWorkspaceBrowserTab({
        workspaceId: req.workspaceId,
        url: req.url,
        intent: { kind: 'url' }
      })
      return { ok: true }
    } catch (error) {
      return {
        ok: false,
        message:
          error instanceof Error && error.message.trim()
            ? error.message
            : parsers.failedPrimaryDelegationActionMessage()
      }
    }
  },
  openWorkspacePortInBrowser: async (
    raw: unknown
  ): Promise<OpenWorkspacePortInPrimaryBrowserResult> => {
    const req = parsers.parseOpenWorkspacePortInBrowserRequest(raw)
    if (!req) {
      return { ok: false, reason: parsers.invalidDelegationPayloadMessage() }
    }
    const state = useAppStore.getState()
    if (req.activeWorktreeId && !parsers.isKnownPrimaryWorkspace(state, req.activeWorktreeId)) {
      return { ok: false, reason: parsers.unavailablePrimaryWorkspaceMessage() }
    }
    if (state.activeView !== 'terminal') {
      state.setActiveView('terminal')
    }
    return openWorkspacePortInBrowser({
      port: req.port,
      activeWorktreeId: req.activeWorktreeId,
      runtimeTarget: req.runtimeTarget,
      createBrowserTab: state.createBrowserTab,
      setRemoteBrowserPageHandle: state.setRemoteBrowserPageHandle,
      openInOrcaBrowser: true,
      localhostLabelRoute: req.localhostLabelRoute
    })
  },
  openTerminalAtPath: async (raw: unknown): Promise<PrimaryDelegationActionResult> => {
    const req = parsers.parseOpenTerminalAtPathRequest(raw)
    if (!req) {
      return { ok: false, message: parsers.invalidDelegationPayloadMessage() }
    }
    if (!parsers.isKnownPrimaryWorkspace(useAppStore.getState(), req.worktreeId)) {
      return { ok: false, message: parsers.unavailablePrimaryWorkspaceMessage() }
    }
    ensurePrimaryTerminalViewAndWorkspace(req.worktreeId)
    const started = await new Promise<boolean>((resolve) => {
      createNewTerminalTab(req.worktreeId, undefined, {
        startupCwd: req.startupCwd,
        onSettled: resolve
      })
    })
    return started
      ? { ok: true }
      : {
          ok: false,
          message: translate(
            'multiWindow.delegation.terminalOpenFailed',
            'Could not open a terminal for this folder.'
          )
        }
  },
  openAddProjectFromFolderModal: (raw: unknown): PrimaryDelegationActionResult => {
    const req = parsers.parseOpenAddProjectFromFolderRequest(raw)
    if (!req) {
      return { ok: false, message: parsers.invalidDelegationPayloadMessage() }
    }
    useAppStore.getState().openModal('confirm-add-project-from-folder', req.modalData)
    return useAppStore.getState().activeModal === 'confirm-add-project-from-folder'
      ? { ok: true }
      : { ok: false, message: parsers.failedPrimaryDelegationActionMessage() }
  },
  activateWorkspace: async (raw: unknown): Promise<PrimaryDelegationActionResult> => {
    const req = parsers.parseActivateWorkspaceRequest(raw)
    if (!req) {
      return { ok: false, message: parsers.invalidDelegationPayloadMessage() }
    }
    const state = useAppStore.getState()
    if (!parsers.isKnownPrimaryWorkspace(state, req.worktreeId, req.executionHostId)) {
      return { ok: false, message: parsers.unavailablePrimaryWorkspaceMessage() }
    }
    if (state.activeView !== 'terminal') {
      state.setActiveView('terminal')
    }
    await activateWorktreeFromSidebar(
      req.worktreeId,
      req.executionHostId,
      req.revealInSidebar !== undefined ? { revealInSidebar: req.revealInSidebar } : undefined
    )
    return useAppStore.getState().activeWorktreeId === req.worktreeId
      ? { ok: true }
      : { ok: false, message: parsers.unavailablePrimaryWorkspaceMessage() }
  },
  vaultJumpToOriginalPane: async (raw: unknown): Promise<VaultJumpToOriginalPaneResult> => {
    const session = parsers.parseAiVaultSessionPayload(raw)
    return session
      ? executePrimaryVaultJumpToOriginalPane(session)
      : { ok: false, opened: false, message: parsers.invalidDelegationPayloadMessage() }
  },
  vaultResumeSession: async (raw: unknown): Promise<PrimaryDelegationActionResult> => {
    const req = parsers.parseVaultResumeSessionRequest(raw)
    return req
      ? executePrimaryVaultResumeSession(req)
      : { ok: false, message: parsers.invalidDelegationPayloadMessage() }
  },
  launchAgentPrompt: (raw: unknown) => executePrimaryLaunchAgentPrompt(raw),
  launchAgentSessionContinuation: (raw: unknown) =>
    executePrimaryLaunchAgentSessionContinuation(raw),
  startFixChecksAgent: (raw: unknown) => executePrimaryStartFixChecksAgent(raw),
  launchSourceControlAgent: (raw: unknown) => executePrimaryLaunchSourceControlAgent(raw),
  revealBotChat: (raw: unknown) => executePrimaryRevealBotChat(raw),
  revealOrchestrationWorker: (raw: unknown) => executePrimaryRevealOrchestrationWorker(raw),
  openBotAutomation: (raw: unknown) => executePrimaryOpenBotAutomation(raw),
  openAgentSettings: (): PrimaryDelegationActionResult => {
    const state = useAppStore.getState()
    state.openSettingsTarget({ pane: 'agents', repoId: null })
    state.openSettingsPage()
    return { ok: true }
  },
  deleteWorktree: (raw: unknown) => executePrimaryDeleteWorktree(raw),
  batchDeleteWorktrees: (raw: unknown) => executePrimaryBatchDeleteWorktrees(raw)
}
