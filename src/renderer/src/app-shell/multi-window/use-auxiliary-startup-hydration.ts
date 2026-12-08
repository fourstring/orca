import { useEffect } from 'react'
import { syncZoomCSSVar } from '@/app-shell/chrome/ui-zoom'
import {
  getStartupErrorFallbackUI,
  hydratePersistedUIAfterStartupRead
} from '@/app-shell/startup/startup-ui-hydration'
import { reconcileHydratedWorkspaceTabModels } from '@/app-shell/startup/reconcile-hydrated-workspace-tab-models'
import { listRuntimeSessionHostsForStartup } from '@/app-shell/startup/startup-runtime-session-hosts'
import { useStartupActions } from '@/app-shell/startup/use-app-startup-actions'
import { ensureLocalRuntimeCapabilities } from '@/runtime/hosts/capabilities/local-runtime-capabilities'
import {
  finishStartupWorktreeHydration,
  refreshStartupWorktrees
} from '@/startup/startup-worktree-refresh'
import { useAppStore } from '@/store/index'
import * as wsRecords from '@/store/workspaces/catalog/workspace-record-fields'
import { seedAuxiliaryWorkspaceContextAtStartup } from '@/window-bus/workspace-context-sync'
import {
  getRepoExecutionHostId,
  LOCAL_EXECUTION_HOST_ID
} from '../../../../shared/execution-host/execution-host'
import { getFolderWorkspaceWorktreeHostId } from '../../../../shared/folder-workspaces/folder-workspace-worktree'
import {
  encodeAuxiliaryEditorDeckRecord,
  toAuxiliaryHydrateEditorPayload,
  toAuxiliaryHydrateTabsPayload,
  type AuxiliaryEditorDeckRecord
} from '../../../../shared/multi-window/auxiliary-editor-deck-types'
import { normalizeAuxiliaryWindowChromeState } from '../../../../shared/multi-window/auxiliary-window-ui-normalization'
import type {
  DetachedSurfaceKind,
  WindowSlotKey
} from '../../../../shared/multi-window/window-descriptor-types'
import type { PersistedUIState } from '../../../../shared/orca-profiles/persisted-ui-state-types'
import {
  folderWorkspaceKey,
  isWorkspaceKey,
  worktreeWorkspaceKey,
  type WorkspaceKey
} from '../../../../shared/workspace/identity/workspace-scope'
import { getRepoIdFromWorktreeId } from '../../../../shared/worktree/id'
import {
  RIGHT_SIDEBAR_MIN_WIDTH,
  RIGHT_SIDEBAR_SIDE_ACTIVITY_BAR_WIDTH
} from '@/components/right-sidebar/layout/right-sidebar-width'
import {
  lockAuxiliaryDeckPersistence,
  parseHydratableAuxiliaryDeckResponse,
  parsedAuxiliaryDeckHasItems,
  unlockAuxiliaryDeckPersistence
} from './auxiliary-deck-persistence-gate'
import { AUXILIARY_NARROW_SIDEBAR_MAX_WIDTH } from './use-auxiliary-content-width-expansion'

function collectDeckWorkspaceKeys(deck: AuxiliaryEditorDeckRecord): WorkspaceKey[] {
  const rawIds = new Set([
    ...Object.keys(deck.deckOpenFilesByWorkspace),
    ...Object.keys(deck.deckTabsByWorkspace),
    ...Object.keys(deck.deckGroupsByWorkspace)
  ])
  return [...rawIds]
    .filter((id) => id.length > 0)
    .map((id) => (isWorkspaceKey(id) ? id : worktreeWorkspaceKey(id)))
}

function resolveFallbackWorktreeHostId(worktreeId: string | null): string | null {
  if (!worktreeId) {
    return null
  }
  const state = useAppStore.getState()
  const folder = wsRecords
    .selectFolderWorkspaces(state)
    .find((entry) => entry.id === worktreeId || folderWorkspaceKey(entry.id) === worktreeId)
  if (folder) {
    return getFolderWorkspaceWorktreeHostId(folder)
  }
  for (const [repoId, list] of Object.entries(wsRecords.selectWorktreesByRepo(state))) {
    if (list.some((wt) => wt.id === worktreeId)) {
      const repo = state.repos.find((entry) => entry.id === repoId)
      return repo ? getRepoExecutionHostId(repo) : LOCAL_EXECUTION_HOST_ID
    }
  }
  if (!worktreeId.startsWith('folder:') && worktreeId.includes('::')) {
    const repoId = getRepoIdFromWorktreeId(worktreeId)
    const matchingRepos = state.repos.filter((entry) => entry.id === repoId)
    if (matchingRepos.length === 1) {
      return getRepoExecutionHostId(matchingRepos[0])
    }
  }
  return null
}

/** Hydrates UI, catalogs, and slot-scoped editor deck for an auxiliary window without terminal restoration. */
export function useAuxiliaryStartupHydration(
  slotKey: WindowSlotKey,
  surfaceKind: DetachedSurfaceKind | null,
  options: { enabled?: boolean } = {}
): void {
  const { enabled = true } = options
  const actions = useStartupActions()

  useEffect(() => {
    if (!enabled) {
      return undefined
    }
    lockAuxiliaryDeckPersistence(slotKey)
    void ensureLocalRuntimeCapabilities()
    let cancelled = false
    let uiHydrated = false

    void (async () => {
      try {
        void actions.fetchOrcaProfiles()
        await actions.fetchSettings({ deferOwnerWorktreeVisibilityDefaults: true })

        const keybindingsPromise = actions.fetchKeybindings()
        keybindingsPromise.catch(() => {})
        const runtimeHostsPromise = listRuntimeSessionHostsForStartup()
        runtimeHostsPromise.catch(() => {})
        const wslMovedPromise = useAppStore.getState().fetchWslMovedProjects()
        wslMovedPromise.catch(() => {})
        const hostSeedPromise = useAppStore.getState().seedReposFromHostCatalogSnapshots()
        hostSeedPromise.catch(() => {})

        const [persistedUI, rawAuxUI, rawDeckResponse] = await Promise.all([
          window.api.ui.get(),
          slotKey !== 'primary'
            ? Promise.resolve(window.api.windows.getAuxiliaryUI(slotKey)).catch(() => null)
            : Promise.resolve(null),
          slotKey !== 'primary'
            ? Promise.resolve(window.api.windows.getAuxiliaryDecks(slotKey)).catch((error) => {
                console.warn('[auxiliary-hydration] Failed to read auxiliary deck:', error)
                return { status: 'unavailable' as const }
              })
            : Promise.resolve({ status: 'ok' as const, deck: null })
        ])
        const deckResolution = parseHydratableAuxiliaryDeckResponse(rawDeckResponse)
        const hasRestoredDeckContent =
          deckResolution.status === 'hydrated' && parsedAuxiliaryDeckHasItems(deckResolution.deck)

        const slotUI = normalizeAuxiliaryWindowChromeState(
          rawAuxUI ?? persistedUI.auxiliaryWindows?.[slotKey]
        )
        const initialRightSidebarOpen =
          surfaceKind === 'right-sidebar' && !hasRestoredDeckContent
            ? true
            : (slotUI.rightSidebarOpen ?? true)
        const recoveredClosedSidebar =
          slotKey !== 'primary' &&
          deckResolution.status !== 'locked' &&
          slotUI.rightSidebarOpen === false &&
          initialRightSidebarOpen
        const initialActivityBarPosition =
          slotUI.activityBarPosition ?? persistedUI.activityBarPosition
        const initialActivityBarSideWidth =
          initialActivityBarPosition === 'side' ? RIGHT_SIDEBAR_SIDE_ACTIVITY_BAR_WIDTH : 0
        const viewportWidth =
          typeof window !== 'undefined' && Number.isFinite(window.innerWidth)
            ? window.innerWidth
            : 0
        const seededCompactSidebarWidth =
          slotKey !== 'primary' &&
          surfaceKind === 'right-sidebar' &&
          !hasRestoredDeckContent &&
          slotUI.rightSidebarWidth === undefined &&
          viewportWidth > 0 &&
          viewportWidth < AUXILIARY_NARROW_SIDEBAR_MAX_WIDTH
            ? Math.max(
                RIGHT_SIDEBAR_MIN_WIDTH,
                Math.round(viewportWidth) - initialActivityBarSideWidth
              )
            : undefined
        const mergedStartupUI: PersistedUIState = {
          ...persistedUI,
          activeView: 'terminal',
          rightSidebarOpen: initialRightSidebarOpen,
          rightSidebarTab: slotUI.rightSidebarTab ?? persistedUI.rightSidebarTab,
          rightSidebarExplorerView:
            slotUI.rightSidebarExplorerView ?? persistedUI.rightSidebarExplorerView,
          rightSidebarWidth:
            seededCompactSidebarWidth ?? slotUI.rightSidebarWidth ?? persistedUI.rightSidebarWidth,
          activityBarPosition: initialActivityBarPosition
        }
        uiHydrated = hydratePersistedUIAfterStartupRead({
          persistedUI: mergedStartupUI,
          cancelled,
          hydratePersistedUI: actions.hydratePersistedUI
        })
        if (uiHydrated && (recoveredClosedSidebar || seededCompactSidebarWidth !== undefined)) {
          if (recoveredClosedSidebar) {
            useAppStore.setState((s) =>
              s.persistedUIWriteBaseline
                ? {
                    persistedUIWriteBaseline: {
                      ...s.persistedUIWriteBaseline,
                      rightSidebarOpen: false
                    }
                  }
                : s
            )
          }
          void Promise.resolve(
            window.api.windows.patchAuxiliaryUI(slotKey, {
              ...(recoveredClosedSidebar ? { rightSidebarOpen: true } : {}),
              ...(seededCompactSidebarWidth !== undefined
                ? { rightSidebarWidth: seededCompactSidebarWidth }
                : {})
            })
          ).catch(() => {})
        }

        await Promise.all([runtimeHostsPromise, wslMovedPromise, hostSeedPromise])
        await actions.fetchReposForAllHosts({ remoteHosts: 'skip' })
        await actions.awaitLocalRepoCatalogSettlement()
        await actions.fetchProjectGroupsForAllHosts({ remoteHosts: 'skip' })
        await actions.fetchFolderWorkspacesForAllHosts({ remoteHosts: 'skip' })
        await window.api.app.awaitGitEnvironmentStartupBarrier()
        await actions.fetchAllWorktrees({
          visibilityOwnerHostId: LOCAL_EXECUTION_HOST_ID,
          hydrationPurge: 'defer'
        })
        await keybindingsPromise
        await actions.awaitLocalRepoCatalogSettlement()

        if (cancelled) {
          return
        }

        if (deckResolution.status === 'hydrated') {
          const hydrationOptions = {
            additionalValidWorkspaceKeys: collectDeckWorkspaceKeys(deckResolution.deck)
          }
          const tabsPayload = toAuxiliaryHydrateTabsPayload(deckResolution.deck)
          const editorPayload = toAuxiliaryHydrateEditorPayload(deckResolution.deck)
          actions.hydrateTabsSession(tabsPayload, hydrationOptions)
          actions.hydrateEditorSession(editorPayload, hydrationOptions)
          reconcileHydratedWorkspaceTabModels(
            tabsPayload,
            useAppStore.getState().reconcileWorktreeTabModels
          )
        }

        const fallbackWorktreeId = persistedUI.lastActiveWorktreeId ?? null
        seedAuxiliaryWorkspaceContextAtStartup(
          slotKey,
          slotUI.workspaceBinding,
          fallbackWorktreeId,
          resolveFallbackWorktreeHostId(fallbackWorktreeId)
        )

        syncZoomCSSVar()
        actions.setHydrationSucceeded(true)
        useAppStore.setState({ workspaceSessionReady: true })
        if (deckResolution.status === 'empty' || deckResolution.status === 'hydrated') {
          unlockAuxiliaryDeckPersistence(
            slotKey,
            encodeAuxiliaryEditorDeckRecord(useAppStore.getState())
          )
        }

        void refreshStartupWorktrees(actions, () => cancelled).then((results) => {
          if (!cancelled) {
            finishStartupWorktreeHydration(results)
          }
        })
      } catch (error) {
        lockAuxiliaryDeckPersistence(slotKey)
        console.error('[auxiliary-hydration] Startup hydration failed:', error)
        if (!cancelled) {
          const fallbackUI = getStartupErrorFallbackUI(uiHydrated)
          if (fallbackUI) {
            actions.hydratePersistedUI(fallbackUI, 'startup')
          }
          useAppStore.setState({ workspaceSessionReady: true })
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [actions, enabled, slotKey, surfaceKind])
}
