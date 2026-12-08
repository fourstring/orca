import { ORCA_MULTI_WINDOW_DISABLED_AT_BUILD } from '../../../../../shared/multi-window/multi-window-switch'
import {
  isWindowRole,
  type OrcaWindowId,
  type RightSidebarDockMode,
  type WindowRole,
  type WindowSlotKey
} from '../../../../../shared/multi-window/window-descriptor-types'
import type { PersistedUIState } from '../../../../../shared/orca-profiles/persisted-ui-state-types'
import { useWindowTopologyStore } from '@/window-bus/window-topology-store'

export const DOCKED_RIGHT_SIDEBAR_MODE: RightSidebarDockMode = Object.freeze({ kind: 'docked' })

export const PENDING_DETACHED_RIGHT_SIDEBAR_WINDOW_ID: OrcaWindowId = 'win_detached_right_sidebar'

export function readCurrentWindowRole(): WindowRole {
  const rawRole = typeof window !== 'undefined' ? window.api?.windows?.bootstrap?.role : undefined
  return isWindowRole(rawRole) ? rawRole : 'primary'
}

export function isPrimaryWorkbenchWindow(): boolean {
  return readCurrentWindowRole() === 'primary'
}

export function isAuxiliaryWorkbenchWindow(): boolean {
  return readCurrentWindowRole() === 'auxiliary-workbench'
}

export function readCurrentWindowSlotKey(): WindowSlotKey {
  const slotKey =
    typeof window !== 'undefined' ? window.api?.windows?.bootstrap?.slotKey : undefined
  return slotKey ?? 'primary'
}

export function canDetachRightSidebarInCurrentWindow(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.api?.windows?.canDetachWindows === true &&
    isPrimaryWorkbenchWindow()
  )
}

export function isPrimaryRightSidebarDetachEnabled(): boolean {
  if (!isPrimaryWorkbenchWindow() || ORCA_MULTI_WINDOW_DISABLED_AT_BUILD) {
    return false
  }
  const windowsApi = typeof window !== 'undefined' ? window.api?.windows : undefined
  return windowsApi === undefined || windowsApi.canDetachWindows === true
}

export function hasPersistedDetachedRightSidebar(
  detachedWindows: PersistedUIState['detachedWindows']
): boolean {
  const spec = detachedWindows?.['right-sidebar']
  return Boolean(
    spec && typeof spec === 'object' && !Array.isArray(spec) && spec.surfaceKind === 'right-sidebar'
  )
}

export function isPrimaryRightSidebarDetached(state: {
  rightSidebarDockMode?: RightSidebarDockMode
}): boolean {
  return isPrimaryWorkbenchWindow() && state.rightSidebarDockMode?.kind === 'detached'
}

export function sameRightSidebarDockMode(
  a: RightSidebarDockMode,
  b: RightSidebarDockMode
): boolean {
  if (a.kind === 'docked' && b.kind === 'docked') {
    return true
  }
  return (
    a.kind === 'detached' &&
    b.kind === 'detached' &&
    a.windowId === b.windowId &&
    a.slotKey === b.slotKey
  )
}

export function resolveHydratedRightSidebarDockState(
  ui: Pick<PersistedUIState, 'detachedWindows'>,
  currentState: {
    rightSidebarDockMode?: RightSidebarDockMode
    rightSidebarStaleDetachedDismissed?: boolean
  }
): {
  rightSidebarDockMode?: RightSidebarDockMode
  rightSidebarStaleDetachedDismissed?: boolean
  forceClosed: boolean
} {
  const hasDockField = currentState.rightSidebarDockMode !== undefined
  const hasDismissedField = currentState.rightSidebarStaleDetachedDismissed !== undefined
  if (!isPrimaryRightSidebarDetachEnabled()) {
    return {
      ...(hasDockField ? { rightSidebarDockMode: DOCKED_RIGHT_SIDEBAR_MODE } : {}),
      ...(hasDismissedField ? { rightSidebarStaleDetachedDismissed: false } : {}),
      forceClosed: false
    }
  }

  const persistedDetached = hasPersistedDetachedRightSidebar(ui.detachedWindows)
  const topology = useWindowTopologyStore.getState()
  const liveTopologyEntry = topology.detachedWindowBySurfaceKind['right-sidebar']

  if (liveTopologyEntry) {
    return {
      rightSidebarDockMode: {
        kind: 'detached',
        windowId: liveTopologyEntry.windowId,
        slotKey: liveTopologyEntry.slotKey
      },
      ...(hasDismissedField ? { rightSidebarStaleDetachedDismissed: false } : {}),
      forceClosed: true
    }
  }

  if (!persistedDetached) {
    return {
      ...(hasDockField ? { rightSidebarDockMode: DOCKED_RIGHT_SIDEBAR_MODE } : {}),
      ...(hasDismissedField ? { rightSidebarStaleDetachedDismissed: false } : {}),
      forceClosed: false
    }
  }

  // Once a live detached window closed or cold-start topology restore settled with no right-sidebar owner,
  // suppress stale persisted detachedWindows['right-sidebar'] until it clears or a live owner appears.
  if (
    currentState.rightSidebarStaleDetachedDismissed ||
    (topology.hasSnapshot && topology.coldStartRestoreSettled)
  ) {
    return {
      ...(hasDockField ? { rightSidebarDockMode: DOCKED_RIGHT_SIDEBAR_MODE } : {}),
      ...(hasDismissedField
        ? {
            rightSidebarStaleDetachedDismissed:
              Boolean(currentState.rightSidebarStaleDetachedDismissed) ||
              currentState.rightSidebarDockMode?.kind === 'detached'
          }
        : {}),
      forceClosed: false
    }
  }

  const current = currentState.rightSidebarDockMode
  const windowId =
    current?.kind === 'detached' ? current.windowId : PENDING_DETACHED_RIGHT_SIDEBAR_WINDOW_ID
  return {
    rightSidebarDockMode: {
      kind: 'detached',
      windowId,
      slotKey: 'right-sidebar'
    },
    ...(hasDismissedField ? { rightSidebarStaleDetachedDismissed: false } : {}),
    forceClosed: true
  }
}

export function buildHydratedRightSidebarDockPatch(
  dockHydration: ReturnType<typeof resolveHydratedRightSidebarDockState>,
  ui: Pick<PersistedUIState, 'rightSidebarOpen'>,
  currentState: { rightSidebarOpen: boolean },
  source: 'startup' | 'startup-fallback' | 'sync'
): {
  rightSidebarOpen: boolean
  rightSidebarDockMode?: RightSidebarDockMode
  rightSidebarStaleDetachedDismissed?: boolean
  rightSidebarEffectiveTab?: null
} {
  return {
    rightSidebarOpen: dockHydration.forceClosed
      ? false
      : source === 'sync' && dockHydration.rightSidebarStaleDetachedDismissed
        ? currentState.rightSidebarOpen
        : typeof ui.rightSidebarOpen === 'boolean'
          ? ui.rightSidebarOpen
          : true,
    ...(dockHydration.rightSidebarDockMode
      ? { rightSidebarDockMode: dockHydration.rightSidebarDockMode }
      : {}),
    ...(dockHydration.rightSidebarStaleDetachedDismissed !== undefined
      ? { rightSidebarStaleDetachedDismissed: dockHydration.rightSidebarStaleDetachedDismissed }
      : {}),
    ...(dockHydration.forceClosed ? { rightSidebarEffectiveTab: null } : {})
  }
}
