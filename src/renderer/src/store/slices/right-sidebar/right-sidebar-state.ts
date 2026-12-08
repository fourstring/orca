import type { EditorGet, EditorSet } from '../editor/types/editor-set-get'
import type {
  OrcaWindowId,
  RightSidebarDockMode,
  WindowSlotKey
} from '../../../../../shared/multi-window/window-descriptor-types'
import type { PersistedUIState } from '../../../../../shared/orca-profiles/persisted-ui-state-types'
import type {
  ActiveRightSidebarTab,
  ActivityBarPosition,
  RightSidebarExplorerView
} from '../../../../../shared/ui-chrome/ui-chrome-types'
import {
  DOCKED_RIGHT_SIDEBAR_MODE,
  PENDING_DETACHED_RIGHT_SIDEBAR_WINDOW_ID,
  isPrimaryRightSidebarDetachEnabled,
  isPrimaryRightSidebarDetached,
  isPrimaryWorkbenchWindow,
  resolveHydratedRightSidebarDockState,
  sameRightSidebarDockMode
} from './right-sidebar-dock-mode'
import { useWindowTopologyStore } from '@/window-bus/window-topology-store'
import { forwardRightSidebarRouteIntent } from './right-sidebar-route-intent'
import {
  buildShowRightSidebarFilesPatch,
  buildShowRightSidebarSearchPatch
} from './right-sidebar-search-state-transitions'

export type RightSidebarState = {
  rightSidebarDockMode: RightSidebarDockMode
  rightSidebarStaleDetachedDismissed: boolean
  rightSidebarOpen: boolean
  rightSidebarWidth: number
  rightSidebarTab: ActiveRightSidebarTab
  rightSidebarExplorerView: RightSidebarExplorerView
  rightSidebarRouteRequestId: number
  /** Whether the latest route asked Agents to focus its search box (keyboard activation of its tab). */
  rightSidebarRouteFocusesVaultSearch: boolean
  /** Set to ask the Agent Session Search panel to widen to all computers and focus its box. */
  aiVaultSearchFocusRequested: boolean
  rightSidebarTabByWorktree: Record<string, ActiveRightSidebarTab>
  rightSidebarExplorerViewByWorktree: Record<string, RightSidebarExplorerView>
  /** In memory: the tab the mounted sidebar renders, which differs from rightSidebarTab when that tab is hidden here. */
  rightSidebarEffectiveTab: ActiveRightSidebarTab | null
  activityBarOrder: string[]
  /** Bot pages keep their own order, so their tabs never move workspace tabs. */
  activityBarBotOrder: string[]
  activityBarHidden: string[]
  setActivityBarOrder: (order: string[]) => void
  setActivityBarBotOrder: (order: string[]) => void
  setActivityBarHidden: (hidden: string[]) => void
  activityBarPosition: ActivityBarPosition
  markRightSidebarDetached: (target: { windowId: OrcaWindowId; slotKey: WindowSlotKey }) => void
  markRightSidebarDocked: (options?: { open?: boolean }) => void
  reconcileRightSidebarDockModeWithPersistedUI: (
    ui: Pick<PersistedUIState, 'detachedWindows'>
  ) => void
  reconcileRightSidebarDockModeWithTopology: () => void
  toggleRightSidebar: () => void
  setRightSidebarOpen: (open: boolean) => void
  setRightSidebarWidth: (width: number) => void
  setRightSidebarTab: (tab: ActiveRightSidebarTab, options?: { focusVaultSearch?: boolean }) => void
  setRightSidebarExplorerView: (view: RightSidebarExplorerView) => void
  showRightSidebarFiles: () => void
  showRightSidebarSearch: (payload?: {
    query?: string | null
    includePattern?: string | null
  }) => void
  showAiVaultSearch: () => void
  clearAiVaultSearchFocusRequest: () => void
  setRightSidebarEffectiveTab: (tab: ActiveRightSidebarTab | null) => void
  setActivityBarPosition: (position: ActivityBarPosition) => void
}

export function createRightSidebarState(set: EditorSet, get: EditorGet): RightSidebarState {
  const ensurePrimaryClosedWhenDetached = (): boolean => {
    const current = get()
    if (!isPrimaryRightSidebarDetached(current)) {
      return false
    }
    if (current.rightSidebarOpen) {
      set({ rightSidebarOpen: false, rightSidebarEffectiveTab: null })
    }
    return true
  }

  return {
    rightSidebarDockMode: DOCKED_RIGHT_SIDEBAR_MODE,
    rightSidebarStaleDetachedDismissed: false,
    rightSidebarOpen: false,
    rightSidebarWidth: 280,
    rightSidebarTab: 'explorer',
    rightSidebarExplorerView: 'files',
    rightSidebarRouteRequestId: 0,
    rightSidebarRouteFocusesVaultSearch: false,
    aiVaultSearchFocusRequested: false,
    rightSidebarTabByWorktree: {},
    rightSidebarExplorerViewByWorktree: {},
    rightSidebarEffectiveTab: null,
    activityBarPosition: 'top',
    activityBarOrder: [],
    activityBarBotOrder: [],
    activityBarHidden: [],
    setActivityBarOrder: (activityBarOrder) => set({ activityBarOrder }),
    setActivityBarBotOrder: (activityBarBotOrder) => set({ activityBarBotOrder }),
    setActivityBarHidden: (activityBarHidden) => set({ activityBarHidden }),
    markRightSidebarDetached: ({ windowId, slotKey }) => {
      if (!isPrimaryRightSidebarDetachEnabled()) {
        return
      }
      set((s) => {
        const nextMode: RightSidebarDockMode = { kind: 'detached', windowId, slotKey }
        if (
          sameRightSidebarDockMode(s.rightSidebarDockMode, nextMode) &&
          !s.rightSidebarStaleDetachedDismissed &&
          !s.rightSidebarOpen &&
          s.rightSidebarEffectiveTab === null &&
          !s.aiVaultSearchFocusRequested &&
          !s.rightSidebarRouteFocusesVaultSearch
        ) {
          return s
        }
        return {
          rightSidebarDockMode: nextMode,
          rightSidebarStaleDetachedDismissed: false,
          rightSidebarOpen: false,
          rightSidebarEffectiveTab: null,
          aiVaultSearchFocusRequested: false,
          rightSidebarRouteFocusesVaultSearch: false
        }
      })
    },
    markRightSidebarDocked: (options) => {
      if (!isPrimaryWorkbenchWindow()) {
        return
      }
      set((s) => {
        const wasDetached = s.rightSidebarDockMode.kind === 'detached'
        const nextOpen =
          options?.open !== undefined ? options.open : wasDetached ? true : s.rightSidebarOpen
        const nextDismissed = wasDetached ? true : s.rightSidebarStaleDetachedDismissed
        if (
          !wasDetached &&
          s.rightSidebarOpen === nextOpen &&
          s.rightSidebarStaleDetachedDismissed === nextDismissed
        ) {
          return s
        }
        return {
          rightSidebarDockMode: DOCKED_RIGHT_SIDEBAR_MODE,
          rightSidebarStaleDetachedDismissed: nextDismissed,
          rightSidebarOpen: nextOpen
        }
      })
    },
    reconcileRightSidebarDockModeWithPersistedUI: (ui) => {
      if (!isPrimaryWorkbenchWindow()) {
        return
      }
      set((s) => {
        const resolved = resolveHydratedRightSidebarDockState(ui, s)
        const nextMode = resolved.rightSidebarDockMode ?? DOCKED_RIGHT_SIDEBAR_MODE
        const nextDismissed =
          resolved.rightSidebarStaleDetachedDismissed ?? s.rightSidebarStaleDetachedDismissed
        const nextOpen = resolved.forceClosed ? false : s.rightSidebarOpen
        const nextEffectiveTab = resolved.forceClosed ? null : s.rightSidebarEffectiveTab
        if (
          sameRightSidebarDockMode(s.rightSidebarDockMode, nextMode) &&
          s.rightSidebarStaleDetachedDismissed === nextDismissed &&
          s.rightSidebarOpen === nextOpen &&
          s.rightSidebarEffectiveTab === nextEffectiveTab
        ) {
          return s
        }
        return {
          rightSidebarDockMode: nextMode,
          rightSidebarStaleDetachedDismissed: nextDismissed,
          rightSidebarOpen: nextOpen,
          rightSidebarEffectiveTab: nextEffectiveTab
        }
      })
    },
    reconcileRightSidebarDockModeWithTopology: () => {
      if (!isPrimaryWorkbenchWindow()) {
        return
      }
      const topology = useWindowTopologyStore.getState()
      const entry = isPrimaryRightSidebarDetachEnabled()
        ? topology.detachedWindowBySurfaceKind['right-sidebar']
        : undefined
      if (entry) {
        get().markRightSidebarDetached({ windowId: entry.windowId, slotKey: entry.slotKey })
        return
      }
      const currentMode = get().rightSidebarDockMode
      if (
        currentMode.kind === 'detached' &&
        (currentMode.windowId !== PENDING_DETACHED_RIGHT_SIDEBAR_WINDOW_ID ||
          topology.coldStartRestoreSettled)
      ) {
        get().markRightSidebarDocked({ open: false })
      }
    },
    toggleRightSidebar: () => {
      if (ensurePrimaryClosedWhenDetached()) {
        forwardRightSidebarRouteIntent({ kind: 'open' })
        return
      }
      set((s) => ({ rightSidebarOpen: !s.rightSidebarOpen }))
    },
    setRightSidebarOpen: (open) => {
      if (ensurePrimaryClosedWhenDetached()) {
        if (open) {
          forwardRightSidebarRouteIntent({ kind: 'open' })
        }
        return
      }
      set({ rightSidebarOpen: open })
    },
    setRightSidebarWidth: (width) => set({ rightSidebarWidth: width }),
    setRightSidebarTab: (tab, options) => {
      if (ensurePrimaryClosedWhenDetached()) {
        if (tab === 'vault' && options?.focusVaultSearch === true) {
          forwardRightSidebarRouteIntent({ kind: 'focus-ai-vault-search' })
        } else {
          forwardRightSidebarRouteIntent({ kind: 'set-tab', tab })
        }
        return
      }
      set((s) => ({
        rightSidebarTab: tab,
        rightSidebarRouteRequestId: s.rightSidebarRouteRequestId + 1,
        rightSidebarRouteFocusesVaultSearch: tab === 'vault' && options?.focusVaultSearch === true,
        ...(tab === 'explorer' ? { rightSidebarExplorerView: 'files' as const } : {})
      }))
    },
    setRightSidebarExplorerView: (view) => {
      if (ensurePrimaryClosedWhenDetached()) {
        forwardRightSidebarRouteIntent({ kind: 'set-explorer-view', view })
        return
      }
      if (view === 'search') {
        get().showRightSidebarSearch()
        return
      }
      get().showRightSidebarFiles()
    },
    showRightSidebarFiles: () => {
      if (ensurePrimaryClosedWhenDetached()) {
        forwardRightSidebarRouteIntent({ kind: 'set-explorer-view', view: 'files' })
        return
      }
      set(buildShowRightSidebarFilesPatch)
    },
    showRightSidebarSearch: (payload) => {
      if (ensurePrimaryClosedWhenDetached()) {
        const query = payload?.query?.trim() ? payload.query : undefined
        const includePattern = payload?.includePattern?.trim() ? payload.includePattern : undefined
        forwardRightSidebarRouteIntent({
          kind: 'focus-search',
          ...(query !== undefined ? { query } : {}),
          ...(includePattern !== undefined ? { includePattern } : {})
        })
        return
      }
      set((s) => buildShowRightSidebarSearchPatch(s, payload))
    },
    // Settings sends the user here; the panel owns scope, so this asks rather than writes.
    showAiVaultSearch: () => {
      if (ensurePrimaryClosedWhenDetached()) {
        forwardRightSidebarRouteIntent({ kind: 'focus-ai-vault-search' })
        return
      }
      set((s) => ({
        rightSidebarOpen: true,
        rightSidebarTab: 'vault' as const,
        rightSidebarRouteRequestId: s.rightSidebarRouteRequestId + 1,
        aiVaultSearchFocusRequested: true
      }))
    },
    clearAiVaultSearchFocusRequest: () => set({ aiVaultSearchFocusRequested: false }),
    setRightSidebarEffectiveTab: (tab) =>
      set((s) => (s.rightSidebarEffectiveTab === tab ? {} : { rightSidebarEffectiveTab: tab })),
    setActivityBarPosition: (position) => set({ activityBarPosition: position })
  }
}
