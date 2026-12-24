import { parseWorkspaceKey } from '../../../../shared/workspace/identity/workspace-scope'
import { splitWorktreeId } from '../../../../shared/worktree/id'
import type { Tab } from '../../../../shared/workspace-layout/tab-groups/tab-types'
import { getFixedWorkspaceOperationRoute } from '@/lib/workspace/ownership/fixed-workspace-operation-route'
import { findIndexedRepoOwnerForHost } from '@/lib/workspace/ownership/repo-owner-index'
import { getKnownExecutionHostIdForWorktree } from '@/lib/workspace/ownership/worktree-runtime-owner'
import { workspaceOwnerKeys } from '@/lib/workspace/ownership/worktree-runtime-owner-state'
import { useAppStore } from '@/store/index'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { findKnownWorktreeById } from '@/store/slices/worktrees/listing/detected-worktree-meta'
import { workspaceCatalogConfirmsAbsence } from '@/store/workspaces/catalog/workspace-catalog-absence'
import type { AppState } from '@/store/types'
import { subscribeAppStoreKeys } from '@/store/use-app-store-keys'
import {
  catalogHostKeyFor,
  hasOwnedFolderWorkspaceOnHost,
  isRuntimeHostUnavailable,
  isWorkspaceActiveOnHost,
  shouldWaitForWorkspaceDiscovery,
  tryKickstartWorkspaceDiscovery,
  type DiscoveryDisplayTarget
} from './window-open-file-workspace-discovery'

export { isWorkspaceActiveOnHost, shouldWaitForWorkspaceDiscovery, tryKickstartWorkspaceDiscovery }

const discoveryExtraKeys = [
  'startupWorktreeRefreshCompleted',
  'runtimeStatusByEnvironmentId',
  'deleteStateByWorktreeId',
  'worktreeCatalogAuthorityByRepoHost',
  'repoCatalogByHost',
  'folderWorkspaceCatalogByHost',
  'sshConnectionStates'
] as const

type OpenFileWatchPhase = 'view' | 'active' | 'discovery'

export function subscribeOpenFileState(
  listener: (state: AppState) => void,
  phase: OpenFileWatchPhase
): () => void {
  const notify = (): void => listener(useAppStore.getState())
  if (phase === 'view') {
    return subscribeAppStoreKeys(['unifiedTabsByWorktree', 'openFiles'], notify)
  }
  if (phase === 'active') {
    return subscribeAppStoreKeys(
      [
        'unifiedTabsByWorktree',
        'openFiles',
        ...workspaceOwnerKeys,
        'activeView',
        'activeGroupIdByWorktree',
        'groupsByWorktree'
      ],
      notify
    )
  }
  return subscribeAppStoreKeys(
    [
      'unifiedTabsByWorktree',
      'openFiles',
      ...workspaceOwnerKeys,
      'activeView',
      'activeGroupIdByWorktree',
      'groupsByWorktree',
      ...discoveryExtraKeys
    ],
    notify
  )
}

export type PairedDisplayTarget = DiscoveryDisplayTarget

export type MatchedOpenFileView = {
  readonly tab: Tab
  readonly file: OpenFile
}

export type WaitSurfaceBaseline = {
  readonly activeWorktreeId: string | null
  readonly activeView: AppState['activeView']
  readonly activeGroupId: string | null
  readonly groupActiveTabId: string | null
}

export type PairedDiscoveryVerdict =
  | { readonly kind: 'ready' }
  | { readonly kind: 'wait' }
  | { readonly kind: 'abort'; readonly reason: 'cancelled' | 'missing_tab' | 'display_mismatch' }

export function workspaceMatchesHost(state: AppState, display: PairedDisplayTarget): boolean {
  const fixed = getFixedWorkspaceOperationRoute(display.workspaceKey)
  if (fixed) {
    return fixed.executionHostId === display.hostId
  }
  const scope = parseWorkspaceKey(display.workspaceKey)
  if (scope?.type === 'folder') {
    if (hasOwnedFolderWorkspaceOnHost(state, scope.folderWorkspaceId, display.hostId)) {
      return true
    }
    if (
      state.startupWorktreeRefreshCompleted === false &&
      !isRuntimeHostUnavailable(state, display.hostId) &&
      !(
        state.folderWorkspaceCatalogByHost &&
        workspaceCatalogConfirmsAbsence(state, display.workspaceKey, display.hostId)
      )
    ) {
      return true
    }
  } else {
    const parsedWorktree = splitWorktreeId(display.workspaceKey)
    if (parsedWorktree?.repoId && parsedWorktree.worktreePath) {
      if (
        findKnownWorktreeById(state, display.workspaceKey, display.hostId) ||
        findIndexedRepoOwnerForHost(state.repos, parsedWorktree.repoId, display.hostId)
      ) {
        return true
      }
      const catalogHost = catalogHostKeyFor(display.hostId)
      if (
        state.startupWorktreeRefreshCompleted === false &&
        catalogHost &&
        !state.repoCatalogByHost?.[catalogHost] &&
        !isRuntimeHostUnavailable(state, display.hostId)
      ) {
        return true
      }
    }
  }
  const known = getKnownExecutionHostIdForWorktree(state, display.workspaceKey)
  return known === null || known === display.hostId
}

export function findMatchingView(
  state: AppState,
  workspaceKey: string,
  view: { readonly tabId: string; readonly entityId: string },
  expectedGroupId: string | undefined
): MatchedOpenFileView | null {
  const tab = (state.unifiedTabsByWorktree?.[workspaceKey] ?? []).find(
    (candidate) =>
      candidate.id === view.tabId &&
      candidate.entityId === view.entityId &&
      (!expectedGroupId || candidate.groupId === expectedGroupId)
  )
  const file = tab ? state.openFiles?.find((entry) => entry.id === view.entityId) : undefined
  return tab && file ? { tab, file } : null
}

export function isTargetViewActive(
  state: AppState,
  display: PairedDisplayTarget,
  view: MatchedOpenFileView
): boolean {
  const workspaceKey = display.workspaceKey
  const { tab, file } = view
  if (
    !isWorkspaceActiveOnHost(state, display) ||
    !workspaceMatchesHost(state, display) ||
    state.activeGroupIdByWorktree?.[workspaceKey] !== tab.groupId
  ) {
    return false
  }
  const group = (state.groupsByWorktree?.[workspaceKey] ?? []).find(
    (entry) => entry.id === tab.groupId
  )
  return Boolean(
    group?.activeTabId === tab.id &&
    findMatchingView(state, workspaceKey, { tabId: tab.id, entityId: file.id }, tab.groupId)
  )
}

function groupActiveTabIdOf(state: AppState, workspaceKey: string, groupId: string): string | null {
  return (
    (state.groupsByWorktree?.[workspaceKey] ?? []).find((entry) => entry.id === groupId)
      ?.activeTabId ?? null
  )
}

export function captureWaitSurfaceBaseline(
  state: AppState,
  workspaceKey: string,
  groupId: string
): WaitSurfaceBaseline {
  return {
    activeWorktreeId: state.activeWorktreeId,
    activeView: state.activeView,
    activeGroupId: state.activeGroupIdByWorktree?.[workspaceKey] ?? null,
    groupActiveTabId: groupActiveTabIdOf(state, workspaceKey, groupId)
  }
}

export function hasUserSwitchedAwayDuringWait(
  state: AppState,
  baseline: WaitSurfaceBaseline,
  workspaceKey: string,
  tab: Tab
): boolean {
  if (
    (state.activeWorktreeId !== baseline.activeWorktreeId &&
      state.activeWorktreeId !== workspaceKey) ||
    (state.activeView !== baseline.activeView && state.activeView !== 'terminal')
  ) {
    return true
  }
  const activeGroupId = state.activeGroupIdByWorktree?.[workspaceKey] ?? null
  if (activeGroupId !== baseline.activeGroupId && activeGroupId !== tab.groupId) {
    return true
  }
  const groupActiveTabId = groupActiveTabIdOf(state, workspaceKey, tab.groupId)
  return groupActiveTabId !== baseline.groupActiveTabId && groupActiveTabId !== tab.id
}

export function evaluateWorkspaceDiscovery(
  state: AppState,
  display: PairedDisplayTarget,
  view: { readonly tabId: string; readonly entityId: string },
  expectedGroupId: string | undefined,
  baseline: WaitSurfaceBaseline
): PairedDiscoveryVerdict {
  const matched = findMatchingView(state, display.workspaceKey, view, expectedGroupId)
  if (!matched) {
    return { kind: 'abort', reason: 'missing_tab' }
  }
  if (!workspaceMatchesHost(state, display)) {
    return { kind: 'abort', reason: 'display_mismatch' }
  }
  if (hasUserSwitchedAwayDuringWait(state, baseline, display.workspaceKey, matched.tab)) {
    return { kind: 'abort', reason: 'cancelled' }
  }
  return shouldWaitForWorkspaceDiscovery(state, display) ? { kind: 'wait' } : { kind: 'ready' }
}

export function isWorkspaceActiveWithView(
  state: AppState,
  display: PairedDisplayTarget,
  view: { readonly tabId: string; readonly entityId: string },
  expectedGroupId: string | undefined
): boolean {
  return (
    isWorkspaceActiveOnHost(state, display) &&
    workspaceMatchesHost(state, display) &&
    Boolean(findMatchingView(state, display.workspaceKey, view, expectedGroupId))
  )
}

export function resolveNavigateFailureReason(
  state: AppState,
  display: PairedDisplayTarget,
  view: { readonly tabId: string; readonly entityId: string },
  expectedGroupId: string | undefined
): 'cancelled' | 'missing_tab' | 'display_mismatch' {
  if (!findMatchingView(state, display.workspaceKey, view, expectedGroupId)) {
    return 'missing_tab'
  }
  return workspaceMatchesHost(state, display) ? 'cancelled' : 'display_mismatch'
}

export function defaultNextFrame(callback: () => void): () => void {
  if (typeof requestAnimationFrame === 'function' && typeof cancelAnimationFrame === 'function') {
    const id = requestAnimationFrame(callback)
    return () => cancelAnimationFrame(id)
  }
  const timer = setTimeout(callback, 0)
  return () => clearTimeout(timer)
}

export function resolvePlacementSelection(
  state: AppState,
  display: PairedDisplayTarget
): { readonly ok: true; readonly activeGroupId: string | null } | { readonly ok: false } {
  if (!workspaceMatchesHost(state, display)) {
    return { ok: false }
  }
  const groups = state.groupsByWorktree?.[display.workspaceKey] ?? []
  const active = state.activeGroupIdByWorktree?.[display.workspaceKey] ?? null
  return { ok: true, activeGroupId: active && groups.some((g) => g.id === active) ? active : null }
}
