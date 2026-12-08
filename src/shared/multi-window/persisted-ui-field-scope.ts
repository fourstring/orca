import {
  ACTIVITY_MARK_FIELDS,
  type ActivityMarkField
} from '../agent-status/activity-marks/activity-mark-patch'
import type { PersistedUIState } from '../orca-profiles/persisted-ui-state-types'
import type { WorktreeKeyedUIPreferenceField } from './window-bus-protocol'
import type { AuxiliaryWindowChromeState } from './window-descriptor-types'

export type PersistedUIBaselineFieldScope =
  | 'window-local-chrome'
  | 'primary-left-sidebar-only'
  | 'global-shared'

export const WINDOW_LOCAL_CHROME_FIELDS = [
  'rightSidebarOpen',
  'rightSidebarTab',
  'rightSidebarExplorerView',
  'rightSidebarWidth',
  'activityBarPosition'
] as const satisfies readonly (keyof AuxiliaryWindowChromeState & keyof PersistedUIState)[]

export type WindowLocalChromeField = (typeof WINDOW_LOCAL_CHROME_FIELDS)[number]

export const PRIMARY_LEFT_SIDEBAR_ONLY_FIELDS = [
  'sidebarWidth',
  'sidebarOpen',
  'groupBy',
  'sortBy',
  'projectOrderBy',
  'showSleepingWorkspaces',
  'workspaceHostScope',
  'visibleWorkspaceHostIds',
  'hideDefaultBranchWorkspace',
  'hideAutomationGeneratedWorkspaces',
  'hideCliCreatedWorkspaces',
  'hideDetachedHeadWorkspaces',
  'hideWorkspacesFromOtherDevices',
  'alwaysShowDefaultBranchWorkspace',
  'filterRepoIds'
] as const satisfies readonly (keyof PersistedUIState)[]

export type PrimaryLeftSidebarOnlyField = (typeof PRIMARY_LEFT_SIDEBAR_ONLY_FIELDS)[number]

export const WORKTREE_KEYED_UI_PREFERENCE_FIELDS = [
  'gitGraphFiltersByWorktree',
  'explorerDisplayRootByWorktree',
  'showDotfilesByWorktree',
  'notificationsMutedByWorktree'
] as const satisfies readonly (WorktreeKeyedUIPreferenceField & keyof PersistedUIState)[]

export const GLOBAL_SHARED_PREFERENCE_FIELDS = [
  ...WORKTREE_KEYED_UI_PREFERENCE_FIELDS,
  ...ACTIVITY_MARK_FIELDS,
  'activityBarOrder',
  'activityBarBotOrder',
  'activityBarHidden',
  'markdownTocPanelWidth',
  'combinedDiffFileTreeWidth'
] as const satisfies readonly (keyof PersistedUIState)[]

export type GlobalSharedPreferenceField = (typeof GLOBAL_SHARED_PREFERENCE_FIELDS)[number]

export type PersistedUIBaselineField =
  | WindowLocalChromeField
  | PrimaryLeftSidebarOnlyField
  | GlobalSharedPreferenceField

export type CanonicalPersistedUIBaseline = Pick<PersistedUIState, PersistedUIBaselineField>

export const PERSISTED_UI_FIELD_SCOPE = {
  rightSidebarOpen: 'window-local-chrome',
  rightSidebarTab: 'window-local-chrome',
  rightSidebarExplorerView: 'window-local-chrome',
  rightSidebarWidth: 'window-local-chrome',
  activityBarPosition: 'window-local-chrome',

  sidebarWidth: 'primary-left-sidebar-only',
  sidebarOpen: 'primary-left-sidebar-only',
  groupBy: 'primary-left-sidebar-only',
  sortBy: 'primary-left-sidebar-only',
  projectOrderBy: 'primary-left-sidebar-only',
  showSleepingWorkspaces: 'primary-left-sidebar-only',
  workspaceHostScope: 'primary-left-sidebar-only',
  visibleWorkspaceHostIds: 'primary-left-sidebar-only',
  hideDefaultBranchWorkspace: 'primary-left-sidebar-only',
  hideAutomationGeneratedWorkspaces: 'primary-left-sidebar-only',
  hideCliCreatedWorkspaces: 'primary-left-sidebar-only',
  hideDetachedHeadWorkspaces: 'primary-left-sidebar-only',
  hideWorkspacesFromOtherDevices: 'primary-left-sidebar-only',
  alwaysShowDefaultBranchWorkspace: 'primary-left-sidebar-only',
  filterRepoIds: 'primary-left-sidebar-only',

  gitGraphFiltersByWorktree: 'global-shared',
  activityBarOrder: 'global-shared',
  activityBarBotOrder: 'global-shared',
  activityBarHidden: 'global-shared',
  markdownTocPanelWidth: 'global-shared',
  combinedDiffFileTreeWidth: 'global-shared',
  explorerDisplayRootByWorktree: 'global-shared',
  showDotfilesByWorktree: 'global-shared',
  notificationsMutedByWorktree: 'global-shared',
  acknowledgedAgentsByPaneKey: 'global-shared',
  activityClearedAtByPaneKey: 'global-shared',
  manuallyUnreadTurnsByPaneKey: 'global-shared'
} as const satisfies Record<PersistedUIBaselineField, PersistedUIBaselineFieldScope>

type AssertBaselineCount = (typeof WINDOW_LOCAL_CHROME_FIELDS)['length'] extends 5
  ? (typeof PRIMARY_LEFT_SIDEBAR_ONLY_FIELDS)['length'] extends 15
    ? (typeof GLOBAL_SHARED_PREFERENCE_FIELDS)['length'] extends 12
      ? true
      : never
    : never
  : never
const _assertBaselineCount: AssertBaselineCount = true
void _assertBaselineCount

const WORKTREE_KEYED_FIELD_SET: ReadonlySet<string> = new Set<WorktreeKeyedUIPreferenceField>(
  WORKTREE_KEYED_UI_PREFERENCE_FIELDS
)

const ACTIVITY_MARK_FIELD_SET: ReadonlySet<string> = new Set<ActivityMarkField>(
  ACTIVITY_MARK_FIELDS
)

export type AuxiliaryPersistedUIDiffPartition = {
  uiSetPatch: Partial<PersistedUIState>
  worktreeKeyedFieldsChanged: WorktreeKeyedUIPreferenceField[]
  auxiliaryLocalPatch: Partial<AuxiliaryWindowChromeState>
}

function isPersistedUIBaselineField(key: string): key is PersistedUIBaselineField {
  return Object.hasOwn(PERSISTED_UI_FIELD_SCOPE, key)
}

function isWorktreeKeyedUIPreferenceField(
  field: PersistedUIBaselineField
): field is WorktreeKeyedUIPreferenceField {
  return WORKTREE_KEYED_FIELD_SET.has(field)
}

export function partitionAuxiliaryPersistedUIDiff(
  diff: Partial<Record<PersistedUIBaselineField, unknown>>
): AuxiliaryPersistedUIDiffPartition {
  const uiSetPatch: Partial<PersistedUIState> = {}
  const worktreeKeyedFieldsChanged: WorktreeKeyedUIPreferenceField[] = []
  const auxiliaryLocalPatch: Partial<AuxiliaryWindowChromeState> = {}

  for (const [key, value] of Object.entries(diff)) {
    if (value === undefined || !isPersistedUIBaselineField(key)) {
      continue
    }
    const scope = PERSISTED_UI_FIELD_SCOPE[key]
    if (scope === 'primary-left-sidebar-only') {
      continue
    }
    if (scope === 'window-local-chrome') {
      Object.assign(auxiliaryLocalPatch, { [key]: value })
      continue
    }
    if (isWorktreeKeyedUIPreferenceField(key)) {
      worktreeKeyedFieldsChanged.push(key)
      continue
    }
    if (ACTIVITY_MARK_FIELD_SET.has(key)) {
      continue
    }
    Object.assign(uiSetPatch, { [key]: value })
  }

  return { uiSetPatch, worktreeKeyedFieldsChanged, auxiliaryLocalPatch }
}
