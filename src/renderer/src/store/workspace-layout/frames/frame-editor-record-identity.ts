import {
  canonicalExecutionHostId,
  LOCAL_EXECUTION_HOST_ID,
  toRuntimeExecutionHostId,
  toSshExecutionHostId,
  type ExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import { sameEditorResource } from '../../../../../shared/workspace-layout/editor-tabs/editor-resource-identity'
import type { Tab } from '../../../../../shared/workspace-layout/tab-groups/tab-types'
import { isEditorTabContentType } from '../../slices/editor/tabs/editor-tab-content-type'
import type { OpenFile } from '../../slices/editor/types/open-file'
import { ownWorkspaceEntries } from '@/lib/workspace/ownership/own-workspace-entries'
export { rekeyConflictingFrameSlices } from './frame-editor-record-rekey'

const trimNull = (value: string | null | undefined): string | null => value?.trim() || null

export function effectiveFrameEditorHost(
  file: Pick<OpenFile, 'externalSshTargetId' | 'operationProvenance' | 'runtimeEnvironmentId'>,
  tabHost?: ExecutionHostId
): ExecutionHostId {
  const opHost = file.operationProvenance?.generation.route.executionHostId
  if (opHost) {
    return canonicalExecutionHostId(opHost) ?? opHost
  }
  const envId = trimNull(file.runtimeEnvironmentId)
  if (envId) {
    return toRuntimeExecutionHostId(envId)
  }
  const sshId = trimNull(file.externalSshTargetId)
  if (sshId) {
    return toSshExecutionHostId(sshId)
  }
  if (tabHost) {
    return canonicalExecutionHostId(tabHost) ?? tabHost
  }
  return LOCAL_EXECUTION_HOST_ID
}

export function hasConflictingTabHost(
  file: Pick<OpenFile, 'externalSshTargetId' | 'operationProvenance' | 'runtimeEnvironmentId'>,
  tabHost?: ExecutionHostId
): boolean {
  if (!tabHost) {
    return false
  }
  const tabCanon = canonicalExecutionHostId(tabHost) ?? tabHost
  const opHost = file.operationProvenance?.generation.route.executionHostId
  if (opHost && (canonicalExecutionHostId(opHost) ?? opHost) !== tabCanon) {
    return true
  }
  const envId = trimNull(file.runtimeEnvironmentId)
  if (envId && toRuntimeExecutionHostId(envId) !== tabCanon) {
    return true
  }
  const sshId = trimNull(file.externalSshTargetId)
  if (sshId && toSshExecutionHostId(sshId) !== tabCanon) {
    return true
  }
  return false
}

function findTabHost(
  tabs: readonly Tab[] | undefined,
  entityId: string
): ExecutionHostId | undefined {
  return tabs?.find((t) => isEditorTabContentType(t.contentType) && t.entityId === entityId)
    ?.executionHostId
}

export function tabHostForEntity(
  unifiedTabsByWorktree: Readonly<Record<string, readonly Tab[] | undefined>>,
  worktreeId: string,
  entityId: string
): ExecutionHostId | undefined {
  const direct = findTabHost(unifiedTabsByWorktree[worktreeId], entityId)
  if (direct) {
    return direct
  }
  let fallback: ExecutionHostId | undefined
  for (const [key, tabs] of ownWorkspaceEntries(unifiedTabsByWorktree)) {
    if (key !== worktreeId) {
      const found = findTabHost(tabs, entityId)
      if (found) {
        const canon = canonicalExecutionHostId(found) ?? found
        if (fallback !== undefined && fallback !== canon) {
          return undefined
        }
        fallback = canon
      }
    }
  }
  return fallback
}

export function isSameFrameEditorRecord(
  existing: OpenFile,
  incoming: OpenFile,
  existingTabHost?: ExecutionHostId,
  incomingTabHost?: ExecutionHostId
): boolean {
  if (existing.worktreeId !== incoming.worktreeId || existing.mode !== incoming.mode) {
    return false
  }
  if (existing.mode === 'diff' && existing.diffSource !== incoming.diffSource) {
    return false
  }
  if (trimNull(existing.runtimeEnvironmentId) !== trimNull(incoming.runtimeEnvironmentId)) {
    return false
  }
  if (
    hasConflictingTabHost(existing, existingTabHost) ||
    hasConflictingTabHost(incoming, incomingTabHost)
  ) {
    return false
  }
  const existingHost = effectiveFrameEditorHost(existing, existingTabHost)
  const incomingHost = effectiveFrameEditorHost(incoming, incomingTabHost)
  if (existingHost !== incomingHost) {
    return false
  }
  const opHost = existing.operationProvenance?.generation.route.executionHostId
  if (
    opHost &&
    incomingTabHost &&
    (canonicalExecutionHostId(opHost) ?? opHost) !==
      (canonicalExecutionHostId(incomingTabHost) ?? incomingTabHost)
  ) {
    return false
  }
  return sameEditorResource(existing, incoming, incomingHost)
}
