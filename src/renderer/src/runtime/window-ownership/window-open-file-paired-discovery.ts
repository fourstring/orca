import {
  parseRoutableExecutionHostId,
  type ExecutionHostId
} from '../../../../shared/execution-host/execution-host'
import { isRuntimeHostContactRevoked } from '../../../../shared/remote-runtime/host-status/runtime-host-status'
import { isFolderRepo } from '../../../../shared/repository/repo-kind'
import { parseWorkspaceKey } from '../../../../shared/workspace/identity/workspace-scope'
import { isFolderWorkspaceInstanceId, splitWorktreeId } from '../../../../shared/worktree/id'
import type { Tab } from '../../../../shared/workspace-layout/tab-groups/tab-types'
import { getDeleteStateForWorktreeHost } from '@/components/sidebar/workspace-actions/deletion/worktree-delete-state-host-match'
import { getFixedWorkspaceOperationRoute } from '@/lib/workspace/ownership/fixed-workspace-operation-route'
import { findIndexedRepoOwnerForHost } from '@/lib/workspace/ownership/repo-owner-index'
import { getKnownExecutionHostIdForWorktree } from '@/lib/workspace/ownership/worktree-runtime-owner'
import { workspaceOwnerKeys } from '@/lib/workspace/ownership/worktree-runtime-owner-state'
import { isRemovedRuntimeEnvironmentId } from '@/store/host-catalog/removed-runtime-host-rows'
import { useAppStore } from '@/store/index'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { getAuthoritativelyRemovedWorktreeIds } from '@/store/slices/worktrees/listing/authoritative-worktree-removal-memory'
import { findKnownWorktreeById } from '@/store/slices/worktrees/listing/detected-worktree-meta'
import { worktreeCatalogConfirmsAbsence } from '@/store/slices/worktrees/listing/worktree-catalog-absence'
import { worktreeCatalogVersionKey } from '@/store/slices/worktrees/listing/worktree-catalog-version-state'
import type { AppState } from '@/store/types'
import { subscribeAppStoreKeys } from '@/store/use-app-store-keys'

const discoveryExtraKeys = [
  'startupWorktreeRefreshCompleted',
  'runtimeStatusByEnvironmentId',
  'deleteStateByWorktreeId',
  'worktreeCatalogAuthorityByRepoHost',
  'repoCatalogByHost',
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

export type PairedDisplayTarget = {
  readonly hostId: ExecutionHostId
  readonly workspaceKey: string
}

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
    state.activeWorktreeId !== workspaceKey ||
    state.activeView !== 'terminal' ||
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

/** True only when a same-host paired Git worktree needs activation and startup catalog discovery has not settled yet. */
export function shouldWaitForPairedGitWorktree(
  state: AppState,
  display: PairedDisplayTarget
): boolean {
  const { workspaceKey, hostId } = display
  if (
    (state.activeWorktreeId === workspaceKey && state.activeView === 'terminal') ||
    state.startupWorktreeRefreshCompleted !== false
  ) {
    return false
  }
  const parsedHost = parseRoutableExecutionHostId(hostId)
  const parsedWorktree = splitWorktreeId(workspaceKey)
  if (
    parsedHost?.kind !== 'runtime' ||
    !parsedWorktree?.repoId ||
    !parsedWorktree.worktreePath ||
    getFixedWorkspaceOperationRoute(workspaceKey) !== null ||
    parseWorkspaceKey(workspaceKey)?.type === 'folder' ||
    isFolderWorkspaceInstanceId(workspaceKey) ||
    findKnownWorktreeById(state, workspaceKey, hostId) ||
    isRemovedRuntimeEnvironmentId(parsedHost.environmentId, state.removedRuntimeEnvironmentIds) ||
    isRuntimeHostContactRevoked(
      state.runtimeStatusByEnvironmentId?.get(parsedHost.environmentId)
    ) ||
    getAuthoritativelyRemovedWorktreeIds(hostId)?.has(workspaceKey) ||
    getDeleteStateForWorktreeHost({ id: workspaceKey, hostId }, state.deleteStateByWorktreeId ?? {})
      ?.isDeleting
  ) {
    return false
  }
  if (
    Array.isArray(state.runtimeEnvironments) &&
    state.worktreeCatalogAuthorityByRepoHost?.[
      worktreeCatalogVersionKey(parsedWorktree.repoId, hostId)
    ] &&
    worktreeCatalogConfirmsAbsence(state, workspaceKey, hostId)
  ) {
    return false
  }
  const hostRepo = findIndexedRepoOwnerForHost(state.repos, parsedWorktree.repoId, hostId)
  return hostRepo ? !isFolderRepo(hostRepo) : !state.repoCatalogByHost?.[hostId]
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

export function evaluatePairedGitWorktreeDiscovery(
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
  return shouldWaitForPairedGitWorktree(state, display) ? { kind: 'wait' } : { kind: 'ready' }
}

export function isWorkspaceActiveWithView(
  state: AppState,
  display: PairedDisplayTarget,
  view: { readonly tabId: string; readonly entityId: string },
  expectedGroupId: string | undefined
): boolean {
  return (
    state.activeWorktreeId === display.workspaceKey &&
    state.activeView === 'terminal' &&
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
