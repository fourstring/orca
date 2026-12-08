import type {
  ActivityBarPosition,
  RightSidebarExplorerView,
  RightSidebarTab
} from '../ui-chrome/ui-chrome-types'

export type OrcaWindowId = `win_${string}`

export function isOrcaWindowId(value: unknown): value is OrcaWindowId {
  return typeof value === 'string' && value.startsWith('win_') && value.length > 4
}

export const WINDOW_ROLES = ['primary', 'auxiliary-workbench', 'companion'] as const
export type WindowRole = (typeof WINDOW_ROLES)[number]
const WINDOW_ROLE_SET: ReadonlySet<string> = new Set<string>(WINDOW_ROLES)

export function isWindowRole(value: unknown): value is WindowRole {
  return typeof value === 'string' && WINDOW_ROLE_SET.has(value)
}

export const DETACHED_SURFACE_KINDS = ['right-sidebar', 'tab-group', 'plugin-panel'] as const
export type DetachedSurfaceKind = (typeof DETACHED_SURFACE_KINDS)[number]
const DETACHED_SURFACE_KIND_SET: ReadonlySet<string> = new Set<string>(DETACHED_SURFACE_KINDS)

export function isDetachedSurfaceKind(value: unknown): value is DetachedSurfaceKind {
  return typeof value === 'string' && DETACHED_SURFACE_KIND_SET.has(value)
}

export type WindowSlotKey =
  | 'primary'
  | 'right-sidebar'
  | `tab-group:${string}`
  | `plugin-panel:${string}`

export function isWindowSlotKey(value: unknown): value is WindowSlotKey {
  if (value === 'primary' || value === 'right-sidebar') {
    return true
  }
  if (typeof value !== 'string') {
    return false
  }
  return (
    (value.startsWith('tab-group:') && value.length > 'tab-group:'.length) ||
    (value.startsWith('plugin-panel:') && value.length > 'plugin-panel:'.length)
  )
}

export type WindowBoundsRect = {
  x: number
  y: number
  width: number
  height: number
}

export type DetachedSurfaceSpec = {
  slotKey: WindowSlotKey
  surfaceKind: DetachedSurfaceKind
  initialWorktreeId?: string | null
  initialExecutionHostId?: string | null
  preferredBounds?: Partial<WindowBoundsRect>
}

export type RightSidebarDockMode =
  | { kind: 'docked' }
  | { kind: 'detached'; windowId: OrcaWindowId; slotKey: WindowSlotKey }

export type AuxiliaryWorkspaceBinding =
  | { mode: 'follow' }
  | { mode: 'pin'; worktreeId: string; executionHostId: string | null }

export type AuxiliaryWindowChromeState = {
  rightSidebarOpen?: boolean
  rightSidebarTab?: RightSidebarTab
  rightSidebarExplorerView?: RightSidebarExplorerView
  rightSidebarWidth?: number
  activityBarPosition?: ActivityBarPosition
  windowBounds?: WindowBoundsRect | null
  windowMaximized?: boolean
  workspaceBinding?: AuxiliaryWorkspaceBinding
}

export type WindowBootstrapSnapshot = {
  windowId: OrcaWindowId
  role: WindowRole
  slotKey: WindowSlotKey
  surfaceKind: DetachedSurfaceKind | null
}

export const WINDOW_ROLE_ARGUMENT_PREFIX = '--orca-window-role='
export const WINDOW_ID_ARGUMENT_PREFIX = '--orca-window-id='
export const WINDOW_SLOT_ARGUMENT_PREFIX = '--orca-window-slot='
export const WINDOW_SURFACE_ARGUMENT_PREFIX = '--orca-window-surface='

const DEFAULT_PRIMARY_BOOTSTRAP: WindowBootstrapSnapshot = {
  windowId: 'win_primary',
  role: 'primary',
  slotKey: 'primary',
  surfaceKind: null
}

function readArgValue(argv: readonly string[], prefix: string): string | undefined {
  const entry = argv.find((arg) => arg.startsWith(prefix))
  return entry === undefined ? undefined : entry.slice(prefix.length)
}

export function parseWindowBootstrapArguments(argv: readonly string[]): WindowBootstrapSnapshot {
  const rawRole = readArgValue(argv, WINDOW_ROLE_ARGUMENT_PREFIX)
  const rawWindowId = readArgValue(argv, WINDOW_ID_ARGUMENT_PREFIX)
  const rawSlotKey = readArgValue(argv, WINDOW_SLOT_ARGUMENT_PREFIX)
  const rawSurfaceKind = readArgValue(argv, WINDOW_SURFACE_ARGUMENT_PREFIX)

  const role = isWindowRole(rawRole) ? rawRole : DEFAULT_PRIMARY_BOOTSTRAP.role
  const windowId = isOrcaWindowId(rawWindowId) ? rawWindowId : DEFAULT_PRIMARY_BOOTSTRAP.windowId
  const slotKey = isWindowSlotKey(rawSlotKey) ? rawSlotKey : DEFAULT_PRIMARY_BOOTSTRAP.slotKey
  const surfaceKind = isDetachedSurfaceKind(rawSurfaceKind) ? rawSurfaceKind : null

  return { windowId, role, slotKey, surfaceKind }
}
