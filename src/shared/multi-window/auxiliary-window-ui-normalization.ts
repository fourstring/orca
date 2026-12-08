import { isPluginPanelTabKey } from '../plugins/frames/plugin-tab-key'
import {
  STATIC_RIGHT_SIDEBAR_TABS,
  type ActivityBarPosition,
  type RightSidebarExplorerView,
  type RightSidebarTab,
  type StaticRightSidebarTab
} from '../ui-chrome/ui-chrome-types'
import {
  isWindowSlotKey,
  type AuxiliaryWindowChromeState,
  type AuxiliaryWorkspaceBinding,
  type WindowBoundsRect,
  type WindowSlotKey
} from './window-descriptor-types'

const AUXILIARY_RIGHT_SIDEBAR_MIN_WIDTH = 220
const AUXILIARY_RIGHT_SIDEBAR_MAX_WIDTH = 2000
const DEFAULT_AUXILIARY_RIGHT_SIDEBAR_WIDTH = 350

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isStaticRightSidebarTab(value: string): value is StaticRightSidebarTab {
  return STATIC_RIGHT_SIDEBAR_TABS.some((candidate) => candidate === value)
}

function normalizeRightSidebarTab(tab: unknown): RightSidebarTab {
  if (typeof tab === 'string' && (isStaticRightSidebarTab(tab) || isPluginPanelTabKey(tab))) {
    return tab
  }
  return 'explorer'
}

function normalizeRightSidebarExplorerView(
  view: unknown,
  tab: RightSidebarTab | undefined
): RightSidebarExplorerView {
  if (view === 'files' || view === 'search') {
    return view
  }
  return tab === 'search' ? 'search' : 'files'
}

function normalizeRightSidebarWidth(width: unknown): number {
  if (typeof width !== 'number' || !Number.isFinite(width)) {
    return DEFAULT_AUXILIARY_RIGHT_SIDEBAR_WIDTH
  }
  return Math.min(
    AUXILIARY_RIGHT_SIDEBAR_MAX_WIDTH,
    Math.max(AUXILIARY_RIGHT_SIDEBAR_MIN_WIDTH, width)
  )
}

function normalizeActivityBarPosition(position: unknown): ActivityBarPosition {
  return position === 'side' ? 'side' : 'top'
}

export function normalizeWindowBoundsRect(raw: unknown): WindowBoundsRect | null {
  if (!isPlainRecord(raw)) {
    return null
  }
  const { x, y, width, height } = raw
  if (
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return null
  }
  return { x, y, width, height }
}

export function normalizeAuxiliaryWorkspaceBinding(raw: unknown): AuxiliaryWorkspaceBinding {
  if (!isPlainRecord(raw) || raw.mode !== 'pin') {
    return { mode: 'follow' }
  }
  if (typeof raw.worktreeId !== 'string' || raw.worktreeId.trim().length === 0) {
    return { mode: 'follow' }
  }
  const executionHostId =
    typeof raw.executionHostId === 'string' && raw.executionHostId.length > 0
      ? raw.executionHostId
      : null
  return {
    mode: 'pin',
    worktreeId: raw.worktreeId,
    executionHostId
  }
}

export function normalizeAuxiliaryWindowChromeState(raw: unknown): AuxiliaryWindowChromeState {
  if (!isPlainRecord(raw)) {
    return {}
  }
  const normalized: AuxiliaryWindowChromeState = {}

  if (typeof raw.rightSidebarOpen === 'boolean') {
    normalized.rightSidebarOpen = raw.rightSidebarOpen
  }
  if (raw.rightSidebarTab !== undefined) {
    normalized.rightSidebarTab = normalizeRightSidebarTab(raw.rightSidebarTab)
  }
  if (raw.rightSidebarExplorerView !== undefined) {
    normalized.rightSidebarExplorerView = normalizeRightSidebarExplorerView(
      raw.rightSidebarExplorerView,
      normalized.rightSidebarTab
    )
  }
  if (raw.rightSidebarWidth !== undefined) {
    normalized.rightSidebarWidth = normalizeRightSidebarWidth(raw.rightSidebarWidth)
  }
  if (raw.activityBarPosition !== undefined) {
    normalized.activityBarPosition = normalizeActivityBarPosition(raw.activityBarPosition)
  }
  if (raw.windowBounds !== undefined) {
    normalized.windowBounds = normalizeWindowBoundsRect(raw.windowBounds)
  }
  if (typeof raw.windowMaximized === 'boolean') {
    normalized.windowMaximized = raw.windowMaximized
  }
  if (raw.workspaceBinding !== undefined) {
    normalized.workspaceBinding = normalizeAuxiliaryWorkspaceBinding(raw.workspaceBinding)
  }

  return normalized
}

export function normalizeAuxiliaryWindowsMap(
  raw: unknown
): Partial<Record<WindowSlotKey, AuxiliaryWindowChromeState>> {
  if (!isPlainRecord(raw)) {
    return {}
  }
  const out: Partial<Record<WindowSlotKey, AuxiliaryWindowChromeState>> = {}
  for (const [slotKey, entry] of Object.entries(raw)) {
    if (slotKey === 'primary' || !isWindowSlotKey(slotKey) || !isPlainRecord(entry)) {
      continue
    }
    out[slotKey] = normalizeAuxiliaryWindowChromeState(entry)
  }
  return out
}
