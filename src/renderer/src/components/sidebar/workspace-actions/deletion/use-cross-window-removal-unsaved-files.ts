import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react'
import { shortcutPlatform } from '@/app-shell/chrome/app-window-chrome'
import { getRuntimeTargetForFileOwner } from '@/lib/files/access/file-owner-runtime-target'
import { getOpenFileExecutionHostId } from '@/lib/workspace/ownership/unified-tab-host-ownership'
import { useAppStore } from '@/store'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { worktreePurgeClosedFileIds } from '@/store/slices/worktrees/teardown/worktree-purge-closed-files'
import type { WorktreePurgeTarget } from '@/store/slices/worktrees/teardown/worktree-purge-target'
import type { AppState } from '@/store/types'
import { callWindowRpc, subscribeWindowEvent } from '@/window-bus/window-bus-client'
import { parseExecutionHostId } from '../../../../../../shared/execution-host/execution-host'
import { buildComparableEditorFileKey } from '../../../../../../shared/multi-window/comparable-editor-file-key'
import {
  isOrcaWindowId,
  isWindowSlotKey,
  type OrcaWindowId,
  type WindowSlotKey
} from '../../../../../../shared/multi-window/window-descriptor-types'
import { useRemovalUnsavedFiles } from './use-removal-unsaved-files'

const DIRTY_LEASE_RPC_NAMESPACE = 'dirtyBufferLease'
const DIRTY_LEASES_CHANGED_TOPIC = 'dirtyBufferLease.changed'

export type CrossWindowDirtyLeaseSummary = {
  readonly comparableKey: string
  readonly ownerWindowId: OrcaWindowId
  readonly ownerSlotKey: WindowSlotKey
  readonly worktreeId: string
  readonly fileId: string
  readonly filePath: string
  readonly relativePath: string
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

function parseDirtyLeaseList(raw: unknown): CrossWindowDirtyLeaseSummary[] {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.leases)
      ? raw.leases
      : null
  if (!list) {
    return []
  }
  const parsed: CrossWindowDirtyLeaseSummary[] = []
  for (const item of list) {
    if (
      isRecord(item) &&
      typeof item.comparableKey === 'string' &&
      item.comparableKey.length > 0 &&
      isOrcaWindowId(item.ownerWindowId) &&
      isWindowSlotKey(item.ownerSlotKey) &&
      typeof item.worktreeId === 'string' &&
      item.worktreeId.length > 0 &&
      typeof item.fileId === 'string' &&
      item.fileId.length > 0 &&
      typeof item.filePath === 'string' &&
      item.filePath.length > 0 &&
      typeof item.relativePath === 'string'
    ) {
      parsed.push({
        comparableKey: item.comparableKey,
        ownerWindowId: item.ownerWindowId,
        ownerSlotKey: item.ownerSlotKey,
        worktreeId: item.worktreeId,
        fileId: item.fileId,
        filePath: item.filePath,
        relativePath: item.relativePath
      })
    }
  }
  return parsed
}

const EMPTY_LEASES: readonly CrossWindowDirtyLeaseSummary[] = []
let cachedLeases: readonly CrossWindowDirtyLeaseSummary[] = EMPTY_LEASES
const leaseSubscribers = new Set<() => void>()
let busSubscriptionCleanup: (() => void) | null = null

function updateCachedLeases(next: readonly CrossWindowDirtyLeaseSummary[]): void {
  cachedLeases = next.length === 0 ? EMPTY_LEASES : next
  leaseSubscribers.forEach((notify) => notify())
}

export function isCrossWindowDirtyLeaseQueryEnabled(): boolean {
  return typeof window !== 'undefined' && window.api?.windows?.canDetachWindows === true
}

function readCurrentWindowId(): OrcaWindowId {
  const id = typeof window !== 'undefined' ? window.api?.windows?.bootstrap?.windowId : undefined
  return isOrcaWindowId(id) ? id : 'win_primary'
}

export async function queryCrossWindowRemovalUnsavedFiles(
  state: AppState,
  targets: readonly WorktreePurgeTarget[]
): Promise<OpenFile[]> {
  if (!isCrossWindowDirtyLeaseQueryEnabled() || targets.length === 0) {
    return []
  }
  try {
    const raw = await callWindowRpc({ kind: 'main' }, DIRTY_LEASE_RPC_NAMESPACE, 'list')
    const parsed = parseDirtyLeaseList(raw)
    updateCachedLeases(parsed)
    return mergeCrossWindowRemovalUnsavedFiles(state, [], parsed, targets)
  } catch {
    return mergeCrossWindowRemovalUnsavedFiles(state, [], cachedLeases, targets)
  }
}

function refreshDirtyLeasesFromMain(): void {
  if (!isCrossWindowDirtyLeaseQueryEnabled()) {
    return
  }
  void callWindowRpc({ kind: 'main' }, DIRTY_LEASE_RPC_NAMESPACE, 'list')
    .then((raw) => updateCachedLeases(parseDirtyLeaseList(raw)))
    .catch(() => undefined)
}

function subscribeCrossWindowDirtyLeases(listener: () => void): () => void {
  if (!isCrossWindowDirtyLeaseQueryEnabled()) {
    return () => {}
  }
  leaseSubscribers.add(listener)
  if (leaseSubscribers.size === 1) {
    busSubscriptionCleanup = subscribeWindowEvent(DIRTY_LEASES_CHANGED_TOPIC, (raw) => {
      updateCachedLeases(parseDirtyLeaseList(raw))
    })
    refreshDirtyLeasesFromMain()
  }
  return () => {
    leaseSubscribers.delete(listener)
    if (leaseSubscribers.size === 0) {
      busSubscriptionCleanup?.()
      busSubscriptionCleanup = null
    }
  }
}

function localFileComparableKey(state: AppState, file: OpenFile): string {
  const target = file.worktreeId
    ? getRuntimeTargetForFileOwner(state, file.worktreeId, file.runtimeEnvironmentId)
    : null
  return buildComparableEditorFileKey({
    environmentId: target?.kind === 'environment' ? target.environmentId : null,
    hostId: getOpenFileExecutionHostId(file),
    filePath: file.filePath,
    platform: shortcutPlatform
  })
}

function leaseToSyntheticOpenFile(lease: CrossWindowDirtyLeaseSummary): OpenFile {
  const sepIndex = lease.comparableKey.indexOf('::')
  const rawScope = sepIndex > 0 ? lease.comparableKey.slice(0, sepIndex) : 'local'
  const parsedHost = parseExecutionHostId(rawScope)
  const runtimeEnvironmentId =
    parsedHost?.kind === 'runtime'
      ? parsedHost.environmentId
      : rawScope !== 'local' && !parsedHost
        ? rawScope
        : undefined
  const externalSshTargetId = parsedHost?.kind === 'ssh' ? parsedHost.targetId : undefined
  return {
    id: `cross-window:${lease.ownerWindowId}:${lease.fileId}`,
    filePath: lease.filePath,
    relativePath: lease.relativePath,
    worktreeId: lease.worktreeId,
    language: 'plaintext',
    isDirty: true,
    mode: 'edit',
    ...(runtimeEnvironmentId ? { runtimeEnvironmentId } : {}),
    ...(externalSshTargetId ? { externalSshTargetId } : {})
  }
}

export function mergeCrossWindowRemovalUnsavedFiles(
  state: AppState,
  localFiles: OpenFile[],
  leases: readonly CrossWindowDirtyLeaseSummary[],
  targets: readonly WorktreePurgeTarget[],
  currentWindowId: OrcaWindowId = readCurrentWindowId()
): OpenFile[] {
  if (leases.length === 0 || targets.length === 0) {
    return localFiles
  }
  const seenComparableKeys = new Set<string>(
    localFiles.map((file) => localFileComparableKey(state, file))
  )
  const syntheticCandidates: OpenFile[] = []
  for (const lease of leases) {
    if (lease.ownerWindowId === currentWindowId || seenComparableKeys.has(lease.comparableKey)) {
      continue
    }
    seenComparableKeys.add(lease.comparableKey)
    syntheticCandidates.push(leaseToSyntheticOpenFile(lease))
  }
  if (syntheticCandidates.length === 0) {
    return localFiles
  }
  const openFiles = syntheticCandidates
  const closedRemoteIds = worktreePurgeClosedFileIds({ ...state, openFiles }, targets)
  const matchedRemote = syntheticCandidates.filter((file) => closedRemoteIds.has(file.id))
  return matchedRemote.length === 0 ? localFiles : [...localFiles, ...matchedRemote]
}

const noopSubscribe = (): (() => void) => () => {}
const readStoreSnapshot = () => useAppStore.getState()

export function useCrossWindowRemovalUnsavedFiles(
  targets: readonly WorktreePurgeTarget[],
  enabled: boolean
): OpenFile[] {
  const localFiles = useRemovalUnsavedFiles(targets, enabled)
  const activeQuery = enabled && targets.length > 0 && isCrossWindowDirtyLeaseQueryEnabled()
  const subscribe = useCallback(
    (listener: () => void) =>
      activeQuery ? subscribeCrossWindowDirtyLeases(listener) : noopSubscribe(),
    [activeQuery]
  )
  const leases = useSyncExternalStore(
    subscribe,
    () => (activeQuery ? cachedLeases : EMPTY_LEASES),
    () => EMPTY_LEASES
  )

  useEffect(() => {
    if (activeQuery) {
      refreshDirtyLeasesFromMain()
    }
  }, [activeQuery, targets])

  return useMemo(() => {
    if (!activeQuery || leases.length === 0) {
      return localFiles
    }
    return mergeCrossWindowRemovalUnsavedFiles(readStoreSnapshot(), localFiles, leases, targets)
  }, [activeQuery, leases, localFiles, targets])
}
