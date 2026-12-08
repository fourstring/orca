import { useEffect } from 'react'
import { useDocumentAppearance } from '@/app-shell/appearance/use-document-appearance'
import { shortcutPlatform } from '@/app-shell/chrome/app-window-chrome'
import { useWindowVisibilityEffects } from '@/app-shell/chrome/use-window-visibility-effects'
import { useRadixBodyPointerEventsRecovery } from '@/app-shell/useRadixBodyPointerEventsRecovery'
import { useClosedEditorTabCleanup } from '@/components/editor/model-lifetime/retention/useClosedEditorTabCleanup'
import { registerOrcaProfileAuthIpcBridge } from '@/components/orca-profiles/orca-profile-auth-ipc-bridge'
import { registerPluginViewIpcBridge } from '@/components/plugins/view/plugin-view-ipc-bridge'
import { useGitStatusPolling } from '@/components/right-sidebar/source-control/sync/useGitStatusPolling'
import { useAppMenuSelectionActions } from '@/hooks/app-commands/useAppMenuSelectionActions'
import { useAppMenuPaste } from '@/hooks/clipboard/menu/useAppMenuPaste'
import * as primaryPaste from '@/hooks/clipboard/primary-selection/usePrimarySelectionPaste'
import { registerAgentStatusIpcBridge } from '@/hooks/ipc-events/agent-status/agent-status-ipc-bridge'
import { registerDirectSshStateIpcBridge } from '@/hooks/ipc-events/direct-ssh/direct-ssh-state-ipc-bridge'
import { registerRateLimitIpcBridge } from '@/hooks/ipc-events/native-app/rate-limit-ipc-bridge'
import { registerUpdaterStatusIpcBridge } from '@/hooks/ipc-events/native-app/updater-status-ipc-bridge'
import { registerZoomIpcBridge } from '@/hooks/ipc-events/native-app/zoom-ipc-bridge'
import { registerRuntimePortForwardsIpcBridge } from '@/hooks/ipc-events/runtime-events/runtime-port-forwards-ipc-bridge'
import { registerBackgroundWorktreeRemovalBridge } from '@/hooks/ipc-events/workspace-catalog/background-worktree-removal-bridge'
import { registerProjectCatalogIpcBridge } from '@/hooks/ipc-events/workspace-catalog/project-catalog-ipc-bridge'
import { createWorktreeEventRuntime } from '@/hooks/ipc-events/workspace-catalog/worktree-event-runtime'
import { useLargeTextControlPaste } from '@/hooks/text-input/paste/useLargeTextControlPaste'
import { useEditorExternalWatch } from '@/hooks/useEditorExternalWatch'
import { getRuntimeTargetForFileOwner } from '@/lib/files/access/file-owner-runtime-target'
import { addAppKeyListener, removeAppKeyListener } from '@/lib/keyboard/app-keyboard-router'
import { getOpenFileExecutionHostId } from '@/lib/workspace/ownership/unified-tab-host-ownership'
import { dispatchWorkspaceTabCommand } from '@/lib/workspace/tabs/workspace-tab-commands'
import { useHostStructuredAgentsSync } from '@/runtime/native-chat/agent-catalogs/host-structured-agents-sync'
import { useHostModelCatalogSnapshotsSync } from '@/runtime/native-chat/model-catalogs/host-model-catalog-snapshots-sync'
import { useUnsavedEditorHostReport } from '@/runtime/workspace-cleanup/unsaved-editor-host-report'
import { useRemoteHostPRAutoRefreshCadence } from '@/store/github/refresh/use-remote-host-pr-auto-refresh-cadence'
import { useAppStore } from '@/store/index'
import { subscribeAuxiliaryRightSidebarRouteIntents } from '@/store/slices/right-sidebar/right-sidebar-route-intent'
import { useVisibleHostedReviewRefresh } from '@/store/slices/hosted-review/refresh/use-visible-hosted-review-refresh'
import { useVisibleReviewRefreshReporting } from '@/store/slices/hosted-review/refresh/use-visible-review-refresh-reporting'
import type { AppState } from '@/store/types'
import { subscribeGlobalAgentDirectoryUpdates } from '@/window-bus/global-agent-directory-store'
import { emitWindowEvent } from '@/window-bus/window-bus-client'
import { startAuxiliaryWorkspaceContextSync } from '@/window-bus/workspace-context-sync'
import {
  getRepoExecutionHostId,
  parseExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import { keybindingMatchesAction } from '../../../../shared/keybindings/matching'
import { buildComparableEditorFileKey } from '../../../../shared/multi-window/comparable-editor-file-key'
import type * as winTypes from '../../../../shared/multi-window/window-descriptor-types'
import { isRuntimeHostContactRevoked } from '../../../../shared/remote-runtime/host-status/runtime-host-status'
import { installAuxiliaryDeckPersistence } from './auxiliary-deck-persistence-gate'
import { useAuxiliaryContentWidthExpansion } from './use-auxiliary-content-width-expansion'
import { useAuxiliaryPersistedUIWriter } from './use-auxiliary-persisted-ui-writer'

function isAuxiliaryRuntimeEnvActive(): boolean {
  const state = useAppStore.getState()
  if (parseExecutionHostId(state.activeWorkspaceExecutionHostId)?.kind === 'runtime') {
    return true
  }
  if (
    state.repos.some(
      (repo) => parseExecutionHostId(getRepoExecutionHostId(repo))?.kind === 'runtime'
    )
  ) {
    return true
  }
  for (const [envId, entry] of state.runtimeStatusByEnvironmentId) {
    if (
      !state.removedRuntimeEnvironmentIds.has(envId) &&
      !isRuntimeHostContactRevoked(entry) &&
      (entry.snapshot?.transport === 'ready' ||
        entry.snapshot?.transport === 'connecting' ||
        entry.status !== null)
    ) {
      return true
    }
  }
  return state.runtimeEnvironments.some(
    (env) =>
      !state.removedRuntimeEnvironmentIds.has(env.id) &&
      !isRuntimeHostContactRevoked(state.runtimeStatusByEnvironmentId.get(env.id))
  )
}

function installAuxiliaryDirtyBufferLeases(): () => void {
  let held = new Map<string, string>()
  const release = (comparableKey: string): void =>
    emitWindowEvent({ kind: 'main' }, 'dirtyBufferLease.release', { comparableKey })
  const syncLeases = (state: AppState): void => {
    const next = new Map<string, string>()
    for (const f of state.openFiles) {
      if ((!f.isDirty && state.editorDrafts[f.id] === undefined) || !f.worktreeId) {
        continue
      }
      const target = getRuntimeTargetForFileOwner(state, f.worktreeId, f.runtimeEnvironmentId)
      const scope = {
        environmentId: target?.kind === 'environment' ? target.environmentId : null,
        hostId: getOpenFileExecutionHostId(f),
        filePath: f.filePath,
        platform: shortcutPlatform
      }
      const key = buildComparableEditorFileKey(scope)
      const sig = `${f.worktreeId}\0${f.id}\0${f.filePath}\0${f.relativePath}`
      next.set(key, sig)
      if (held.get(key) !== sig) {
        emitWindowEvent({ kind: 'main' }, 'dirtyBufferLease.acquire', {
          ...scope,
          worktreeId: f.worktreeId,
          fileId: f.id,
          relativePath: f.relativePath
        })
      }
    }
    held.forEach((_sig, key) => !next.has(key) && release(key))
    held = next
  }
  syncLeases(useAppStore.getState())
  const stop = useAppStore.subscribe(
    (s, p) => (s.openFiles !== p.openFiles || s.editorDrafts !== p.editorDrafts) && syncLeases(s)
  )
  return () => {
    stop()
    held.forEach((_sig, key) => release(key))
    held.clear()
  }
}

function installAuxiliaryIpcAndShortcuts(
  surfaceKind: winTypes.DetachedSurfaceKind | null
): () => void {
  const unsubs: (() => void)[] = []
  const worktreeRuntime = createWorktreeEventRuntime(unsubs, isAuxiliaryRuntimeEnvActive)
  const agentStatusBridge = registerAgentStatusIpcBridge(unsubs)
  // Why: omit registerRuntimeClientIpcBridge (advertises browser-page hosting, terminal PTY batches, and Pin-overriding activation).
  const statusApi = window.api.runtimeEnvironments
  let live = true
  const pull = <T>(p: Promise<T>, fn: (v: T) => void): void => {
    void p.then((v) => live && fn(v)).catch(() => {})
  }
  if (statusApi?.onCatalogChanged) {
    unsubs.push(
      statusApi.onCatalogChanged(() =>
        pull(statusApi.list(), useAppStore.getState().setRuntimeEnvironments)
      )
    )
  }
  if (statusApi?.onStatusChanged) {
    const apply = useAppStore.getState().applyRuntimeHostStatusSnapshot
    unsubs.push(statusApi.onStatusChanged(apply))
    pull(statusApi.getStatusSnapshots(), (l) => l.forEach(apply))
  }
  const wslApi = statusApi?.wslHosts
  if (typeof wslApi?.onStatusChanged === 'function') {
    const applyWsl = useAppStore.getState().applyWslHostStatus
    unsubs.push(wslApi.onStatusChanged(applyWsl))
    if (typeof wslApi.onCapabilityChanged === 'function') {
      unsubs.push(
        wslApi.onCapabilityChanged((c) => {
          useAppStore.getState().setWslHostServerFiles(c.serverFiles)
          useAppStore.getState().setWslHostsAcceptNewWork(c.acceptsNewWork !== false)
        })
      )
    }
    pull(wslApi.getStatuses(), (l) => l.forEach(applyWsl))
  }
  // Why: include worktree-removal and port-forward bridges so open editor tabs and detached PortsPanel stay synchronized.
  ;[
    registerBackgroundWorktreeRemovalBridge,
    registerRuntimePortForwardsIpcBridge,
    registerOrcaProfileAuthIpcBridge,
    registerRateLimitIpcBridge,
    registerUpdaterStatusIpcBridge,
    registerZoomIpcBridge
  ].forEach((reg) => reg(unsubs))
  const refreshQueue = worktreeRuntime.worktreeChangeRefreshQueue
  registerProjectCatalogIpcBridge(unsubs, refreshQueue, isAuxiliaryRuntimeEnvActive, () => {})
  if (surfaceKind === 'right-sidebar') {
    registerPluginViewIpcBridge(unsubs)
  }
  const stopSsh = registerDirectSshStateIpcBridge(unsubs)
  unsubs.push(
    window.api.settings.onChanged((u) => {
      const prev = useAppStore.getState().settings
      if (prev) {
        const notifications = { ...prev.notifications, ...u.notifications }
        useAppStore.setState({ settings: { ...prev, ...u, notifications } })
      }
    })
  )
  if (window.api.keybindings) {
    unsubs.push(window.api.keybindings.onChanged(useAppStore.getState().setKeybindingSnapshot))
  }

  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.defaultPrevented || e.isComposing) {
      return
    }
    const s = useAppStore.getState()
    const hit = (id: Parameters<typeof keybindingMatchesAction>[0]): boolean =>
      keybindingMatchesAction(id, e, shortcutPlatform, s.keybindings, { context: 'app' })
    if (hit('tab.close') && s.activeWorktreeId) {
      const groups = s.groupsByWorktree[s.activeWorktreeId]
      const gid = s.activeGroupIdByWorktree[s.activeWorktreeId] ?? groups?.[0]?.id
      const tabId = groups?.find((g) => g.id === gid)?.activeTabId
      if (tabId) {
        e.preventDefault()
        dispatchWorkspaceTabCommand({
          type: 'close',
          target: { kind: 'tab', worktreeId: s.activeWorktreeId, tabId }
        })
      }
      return
    }
    for (const [id, run] of [
      [
        'tab.reopenClosed',
        () => Boolean(s.activeWorktreeId && s.reopenClosedEditorTab(s.activeWorktreeId))
      ],
      ['sidebar.right.toggle', s.toggleRightSidebar],
      ['sidebar.explorer.toggle', s.showRightSidebarFiles],
      ['sidebar.search.toggle', s.showRightSidebarSearch]
    ] as const) {
      if (hit(id)) {
        e.preventDefault()
        run()
        return
      }
    }
  }
  addAppKeyListener('keydown', onKeyDown)
  return () => {
    live = false
    removeAppKeyListener('keydown', onKeyDown)
    agentStatusBridge.disposeAsyncState()
    agentStatusBridge.unsubscribeStore()
    unsubs.forEach((off) => off())
    stopSsh()
  }
}

/** Connects allowlisted auxiliary shell services, deck persistence, dirty leases, and Follow/Pin sync. */
export function useAuxiliaryShellServices(
  slotKey: winTypes.WindowSlotKey,
  surfaceKind: winTypes.DetachedSurfaceKind | null,
  options: { enabled?: boolean } = {}
): void {
  const { enabled = true } = options
  const workspaceSessionReady = useAppStore((s) => s.workspaceSessionReady)
  const sessionActive = enabled && workspaceSessionReady
  const openEditorTabCount = useAppStore((s) =>
    s.activeWorktreeId ? (s.unifiedTabsByWorktree[s.activeWorktreeId]?.length ?? 0) : 0
  )
  const middleClick = useAppStore((s) =>
    primaryPaste.resolvePrimarySelectionMiddleClickPaste(
      s.settings?.primarySelectionMiddleClickPaste
    )
  )

  useDocumentAppearance()
  useWindowVisibilityEffects()
  useRadixBodyPointerEventsRecovery()
  useClosedEditorTabCleanup()
  useUnsavedEditorHostReport()
  useEditorExternalWatch()
  useGitStatusPolling({ enabled: sessionActive })
  useVisibleHostedReviewRefresh({ enabled: sessionActive })
  useVisibleReviewRefreshReporting()
  useRemoteHostPRAutoRefreshCadence()
  useHostStructuredAgentsSync()
  useHostModelCatalogSnapshotsSync()
  useAppMenuPaste()
  useAppMenuSelectionActions()
  useLargeTextControlPaste()
  primaryPaste.usePrimarySelectionPaste(middleClick)
  useAuxiliaryPersistedUIWriter(enabled ? slotKey : 'primary')
  useAuxiliaryContentWidthExpansion(openEditorTabCount, { enabled: sessionActive })

  useEffect(() => {
    if (!enabled) {
      return undefined
    }
    const cleanups = [
      startAuxiliaryWorkspaceContextSync(slotKey),
      subscribeGlobalAgentDirectoryUpdates(),
      installAuxiliaryDeckPersistence(slotKey),
      installAuxiliaryDirtyBufferLeases(),
      installAuxiliaryIpcAndShortcuts(surfaceKind),
      ...(surfaceKind === 'right-sidebar'
        ? [subscribeAuxiliaryRightSidebarRouteIntents({ getTarget: () => useAppStore.getState() })]
        : [])
    ]
    return () => cleanups.forEach((stop) => stop())
  }, [enabled, slotKey, surfaceKind])
}
