import type {
  RightSidebarRouteIntent,
  WindowBusTarget
} from '../../../../../shared/multi-window/window-bus-protocol'
import { isPluginPanelTabKey } from '../../../../../shared/plugins/frames/plugin-tab-key'
import {
  STATIC_RIGHT_SIDEBAR_TABS,
  type RightSidebarExplorerView,
  type RightSidebarTab
} from '../../../../../shared/ui-chrome/ui-chrome-types'
import { getDefaultWindowBusClient, type WindowBusClient } from '@/window-bus/window-bus-client'
import { normalizeRightSidebarRoute } from './right-sidebar-route'
import type { RightSidebarState } from './right-sidebar-state'
import type { ExplorerDirState } from '../editor/explorer/explorer-dir-state'

export const RIGHT_SIDEBAR_APPLY_INTENT_TOPIC = 'rightSidebar.applyIntent'

export const RIGHT_SIDEBAR_SURFACE_OWNER_TARGET: WindowBusTarget = Object.freeze({
  kind: 'surface-owner',
  surfaceKind: 'right-sidebar'
})

const STATIC_TAB_SET: ReadonlySet<string> = new Set(STATIC_RIGHT_SIDEBAR_TABS)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isRightSidebarTabValue(value: unknown): value is RightSidebarTab {
  return typeof value === 'string' && (STATIC_TAB_SET.has(value) || isPluginPanelTabKey(value))
}

function isRightSidebarExplorerViewValue(value: unknown): value is RightSidebarExplorerView {
  return value === 'files' || value === 'search'
}

export function isRightSidebarRouteIntent(value: unknown): value is RightSidebarRouteIntent {
  if (!isRecord(value) || typeof value.kind !== 'string') {
    return false
  }
  switch (value.kind) {
    case 'open':
      return true
    case 'set-tab':
      return isRightSidebarTabValue(value.tab)
    case 'set-explorer-view':
      return isRightSidebarExplorerViewValue(value.view)
    case 'reveal-file':
      return (
        typeof value.filePath === 'string' &&
        value.filePath.length > 0 &&
        (value.worktreeId === undefined ||
          value.worktreeId === null ||
          typeof value.worktreeId === 'string')
      )
    case 'focus-search':
      return (
        (value.query === undefined || typeof value.query === 'string') &&
        (value.includePattern === undefined || typeof value.includePattern === 'string')
      )
    case 'focus-ai-vault-search':
      return value.query === undefined || typeof value.query === 'string'
    default:
      return false
  }
}

export function forwardRightSidebarRouteIntent(
  intent: RightSidebarRouteIntent,
  client?: WindowBusClient
): void {
  ;(client ?? getDefaultWindowBusClient()).emitWindowEvent(
    RIGHT_SIDEBAR_SURFACE_OWNER_TARGET,
    RIGHT_SIDEBAR_APPLY_INTENT_TOPIC,
    intent
  )
}

export type RightSidebarRouteIntentTarget = Pick<
  RightSidebarState,
  | 'setRightSidebarOpen'
  | 'setRightSidebarTab'
  | 'setRightSidebarExplorerView'
  | 'showRightSidebarFiles'
  | 'showRightSidebarSearch'
  | 'showAiVaultSearch'
> &
  Pick<ExplorerDirState, 'revealInExplorer'> & {
    readonly activeWorktreeId: string | null
  }

export function applyRightSidebarRouteIntent(
  target: RightSidebarRouteIntentTarget,
  intent: RightSidebarRouteIntent
): void {
  switch (intent.kind) {
    case 'open':
      target.setRightSidebarOpen(true)
      return
    case 'set-tab': {
      if (intent.tab === 'search') {
        target.showRightSidebarSearch()
        return
      }
      const normalized = normalizeRightSidebarRoute(intent.tab)
      if (normalized.rightSidebarTab === 'explorer') {
        target.showRightSidebarFiles()
        return
      }
      target.setRightSidebarOpen(true)
      target.setRightSidebarTab(normalized.rightSidebarTab)
      return
    }
    case 'set-explorer-view':
      if (intent.view === 'search') {
        target.showRightSidebarSearch()
      } else {
        target.showRightSidebarFiles()
      }
      return
    case 'reveal-file': {
      const worktreeId = intent.worktreeId ?? target.activeWorktreeId
      target.showRightSidebarFiles()
      if (worktreeId) {
        target.revealInExplorer(worktreeId, intent.filePath)
      }
      return
    }
    case 'focus-search':
      target.showRightSidebarSearch(
        intent.query !== undefined || intent.includePattern !== undefined
          ? {
              ...(intent.query !== undefined ? { query: intent.query } : {}),
              ...(intent.includePattern !== undefined
                ? { includePattern: intent.includePattern }
                : {})
            }
          : undefined
      )
      return
    case 'focus-ai-vault-search':
      target.showAiVaultSearch()
  }
}

export function subscribeAuxiliaryRightSidebarRouteIntents(options: {
  getTarget: () => RightSidebarRouteIntentTarget
  client?: WindowBusClient
}): () => void {
  const bus = options.client ?? getDefaultWindowBusClient()
  return bus.subscribeWindowEvent(RIGHT_SIDEBAR_APPLY_INTENT_TOPIC, (payload) => {
    if (isRightSidebarRouteIntent(payload)) {
      applyRightSidebarRouteIntent(options.getTarget(), payload)
    }
  })
}
