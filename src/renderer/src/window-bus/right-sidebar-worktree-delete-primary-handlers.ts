import {
  runWorktreeBatchDelete,
  runWorktreeDelete
} from '@/components/sidebar/workspace-actions/deletion/delete-worktree-flow'
import type {
  WorktreeDeleteIdentity,
  WorktreeDeleteOptions
} from '@/components/sidebar/workspace-actions/deletion/worktree-delete-request'
import { parseExecutionHostId } from '../../../shared/execution-host/execution-host'
import { invalidDelegationPayloadMessage } from './right-sidebar-delegation-payload-parsers'
import type { PrimaryDelegationActionResult } from './right-sidebar-delegation-types'
import { isRecord } from './window-bus-wire'

function parseOptionalHostId(raw: unknown): WorktreeDeleteOptions['expectedHostId'] {
  if (typeof raw !== 'string' || raw.length === 0) {
    return undefined
  }
  return parseExecutionHostId(raw)?.id
}

function parseDeleteIdentities(
  raw: unknown
): readonly string[] | readonly WorktreeDeleteIdentity[] | null {
  if (!Array.isArray(raw) || raw.length === 0) {
    return null
  }
  if (raw.every((item) => typeof item === 'string' && item.length > 0)) {
    return raw
  }
  const identities: WorktreeDeleteIdentity[] = []
  for (const item of raw) {
    if (!isRecord(item) || typeof item.id !== 'string' || item.id.length === 0) {
      return null
    }
    const hostId = parseOptionalHostId(item.hostId)
    identities.push({
      id: item.id,
      ...(hostId !== undefined ? { hostId } : {}),
      ...(Object.hasOwn(item, 'instanceId') &&
      (typeof item.instanceId === 'string' || item.instanceId === undefined)
        ? { instanceId: item.instanceId }
        : {})
    })
  }
  return identities
}

export function executePrimaryDeleteWorktree(raw: unknown): PrimaryDelegationActionResult {
  if (!isRecord(raw) || typeof raw.worktreeId !== 'string' || raw.worktreeId.length === 0) {
    return { ok: false, message: invalidDelegationPayloadMessage() }
  }
  const expectedHostId = parseOptionalHostId(raw.expectedHostId)
  const options: WorktreeDeleteOptions = {
    ...(expectedHostId !== undefined ? { expectedHostId } : {}),
    ...(raw.hasExpectedInstanceId === true &&
    (typeof raw.expectedInstanceId === 'string' || raw.expectedInstanceId === undefined)
      ? { expectedInstanceId: raw.expectedInstanceId }
      : {})
  }
  runWorktreeDelete(raw.worktreeId, options)
  return { ok: true }
}

export function executePrimaryBatchDeleteWorktrees(raw: unknown): PrimaryDelegationActionResult {
  if (!isRecord(raw)) {
    return { ok: false, message: invalidDelegationPayloadMessage() }
  }
  const requestedWorktrees = parseDeleteIdentities(raw.requestedWorktrees)
  if (!requestedWorktrees) {
    return { ok: false, message: invalidDelegationPayloadMessage() }
  }
  const started = runWorktreeBatchDelete(requestedWorktrees, {
    ...(typeof raw.forceConfirm === 'boolean' ? { forceConfirm: raw.forceConfirm } : {}),
    ...(typeof raw.forceOnConfirm === 'boolean' ? { forceOnConfirm: raw.forceOnConfirm } : {})
  })
  return { ok: started, alreadyNotified: !started }
}
