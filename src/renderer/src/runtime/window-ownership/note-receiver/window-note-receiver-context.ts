import type { RuntimeClientTarget } from '../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { isRuntimeHostContactRevoked } from '../../../../../shared/remote-runtime/host-status/runtime-host-status'
import { parseRelayedWslHostEnvironmentId } from '../../../../../shared/remote-runtime/relay/relayed-wsl-host-id'
import { hasRelayTerminalGuardCapability } from '../../../../../shared/terminal/runtime-policy/relay-terminal-guard'
import { TERMINAL_SEND_INCARNATION_GUARD_RUNTIME_CAPABILITY } from '../../../../../shared/terminal/runtime-policy/terminal-runtime-capabilities'
import type { WindowReplyRefusal } from '../../../../../shared/window-ownership/window-request'
import { getDeleteStateForWorktreeHost } from '@/components/sidebar/workspace-actions/deletion/worktree-delete-state-host-match'
import type { ActiveAgentNotesSendResult } from '@/lib/agent-session/messaging/terminal/active-agent-note-send-result'
import type { GuardedTerminalHostBinding } from '@/lib/agent-session/messaging/terminal/active-agent-terminal-host-binding'
import {
  answersAsTeammateDevice,
  runtimeEnvironmentPairingId
} from '@/runtime/hosts/teammate-views/teammate-view-environment'
import {
  getRuntimeEnvironmentRegistration,
  getRuntimeEnvironmentRevision,
  type RuntimeEnvironmentRegistration
} from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import { isRemovedRuntimeEnvironmentId } from '@/store/host-catalog/removed-runtime-host-rows'
import type { DiffCommentOwner } from '@/store/slices/diff-comments/diff-comment-owner'
import { readAppRuntimeStatuses } from '@/store/slices/runtime-status/views/app-runtime-status-binding'
import { getAuthoritativelyRemovedWorktreeIds } from '@/store/slices/worktrees/listing/authoritative-worktree-removal-memory'
import { findKnownWorktreeById } from '@/store/slices/worktrees/listing/detected-worktree-meta'
import type { AppState } from '@/store/types'
import {
  hasCurrentWindowShareForDisplay,
  type NoteOwnerDisplay
} from '../note-source/note-source-display'
import { resolveWindowNoteOwner } from './window-note-owner'

const VALID_REFUSAL_REASONS = new Map<string, WindowReplyRefusal['reason']>(
  (
    [
      'display_mismatch',
      'layout_unavailable',
      'stale_layout',
      'ambiguous_group',
      'ambiguous_tab',
      'missing_group',
      'missing_tab',
      'binding_changed',
      'owner_empty',
      'no_share',
      'window_unavailable',
      'moved',
      'unsupported',
      'invalid_request',
      'forbidden',
      'busy',
      'cancelled',
      'timeout',
      'id_conflict'
    ] as const
  ).map((reason) => [reason, reason])
)

export type OwnedWindowShare = {
  readonly owner: DiffCommentOwner
  readonly runtimeTarget: RuntimeClientTarget
  readonly pairingId: string | null
  readonly registration: RuntimeEnvironmentRegistration | undefined
}

export type OwnedWindowShareResolution =
  | { readonly ok: true; readonly share: OwnedWindowShare }
  | { readonly ok: false; readonly refusal: WindowReplyRefusal['reason'] }

export function refused(reason: WindowReplyRefusal['reason']): WindowReplyRefusal {
  return { status: 'notExecuted', reason }
}

export function toWindowReplyRefusalReason(
  reason: string | undefined,
  fallback: WindowReplyRefusal['reason']
): WindowReplyRefusal['reason'] {
  return (reason ? VALID_REFUSAL_REASONS.get(reason) : undefined) ?? fallback
}

export function remainingDeliveryBudgetMs(expiresAt: number, capMs: number): number {
  return Number.isFinite(expiresAt) ? Math.min(capMs, Math.max(0, expiresAt - Date.now())) : 0
}

export function runtimeTargetForDiffCommentOwner(owner: DiffCommentOwner): RuntimeClientTarget {
  if (owner.kind === 'folder') {
    return owner.runtimeEnvironmentId
      ? { kind: 'environment', environmentId: owner.runtimeEnvironmentId }
      : { kind: 'local' }
  }
  return owner.authority.endpoint.kind === 'environment'
    ? { kind: 'environment', environmentId: owner.authority.endpoint.environmentId }
    : { kind: 'local' }
}

export function resolveOwnedWindowShare(
  state: AppState,
  display: NoteOwnerDisplay,
  isInstalled: () => boolean,
  expiresAt: number,
  options: {
    readonly ownerKey?: string
    readonly expectedRegistration?: RuntimeEnvironmentRegistration
  } = {}
): OwnedWindowShareResolution {
  if (!isInstalled()) {
    return { ok: false, refusal: 'cancelled' }
  }
  if (!Number.isFinite(expiresAt) || Date.now() >= expiresAt) {
    return { ok: false, refusal: 'timeout' }
  }
  if (!hasCurrentWindowShareForDisplay(display)) {
    return { ok: false, refusal: 'no_share' }
  }
  const owner = resolveWindowNoteOwner(state, display, options.ownerKey)
  if (!owner) {
    return { ok: false, refusal: 'display_mismatch' }
  }
  const runtimeTarget = runtimeTargetForDiffCommentOwner(owner)
  if (answersAsTeammateDevice(runtimeTarget)) {
    return { ok: false, refusal: 'unsupported' }
  }
  if (runtimeTarget.kind !== 'environment') {
    if (display.server !== undefined) {
      return { ok: false, refusal: 'display_mismatch' }
    }
    return {
      ok: true,
      share: { owner, runtimeTarget, pairingId: null, registration: undefined }
    }
  }
  const { environmentId } = runtimeTarget
  if (!display.server) {
    return { ok: false, refusal: 'display_mismatch' }
  }
  const pairingId = runtimeEnvironmentPairingId(environmentId)
  if (pairingId === null) {
    return { ok: false, refusal: 'unsupported' }
  }
  const registration = getRuntimeEnvironmentRegistration(pairingId)
  const expectedReg = options.expectedRegistration
  if (expectedReg !== undefined && registration !== expectedReg) {
    return { ok: false, refusal: 'binding_changed' }
  }
  const currentRevision = getRuntimeEnvironmentRevision(pairingId)
  if (currentRevision !== undefined && currentRevision !== display.server.pairingRevision) {
    return { ok: false, refusal: 'binding_changed' }
  }
  if (isRemovedRuntimeEnvironmentId(environmentId, state.removedRuntimeEnvironmentIds)) {
    return { ok: false, refusal: 'window_unavailable' }
  }
  const statuses = readAppRuntimeStatuses()
  if (
    isRuntimeHostContactRevoked(statuses.get(environmentId)) ||
    (pairingId !== environmentId && isRuntimeHostContactRevoked(statuses.get(pairingId)))
  ) {
    return { ok: false, refusal: 'window_unavailable' }
  }
  if (state.wslHostStatuses?.[environmentId]?.state === 'distro-stopped') {
    return { ok: false, refusal: 'window_unavailable' }
  }
  return {
    ok: true,
    share: { owner, runtimeTarget, pairingId, registration }
  }
}

export function resolveWorkspaceWriteDisabledReason(
  state: AppState,
  display: Pick<NoteOwnerDisplay, 'hostId' | 'workspaceKey'>
): string | null {
  if (getAuthoritativelyRemovedWorktreeIds(display.hostId)?.has(display.workspaceKey)) {
    return 'Workspace is no longer available'
  }
  const deleting = getDeleteStateForWorktreeHost(
    { id: display.workspaceKey, hostId: display.hostId },
    state.deleteStateByWorktreeId ?? {}
  )?.isDeleting
  if (deleting) {
    return 'Workspace is being deleted'
  }
  const known = findKnownWorktreeById(state, display.workspaceKey, display.hostId)
  if (known?.removing) {
    return 'Workspace is being deleted'
  }
  if (known?.isArchived) {
    return 'Workspace is archived'
  }
  return null
}

export function hasVerifiedIncarnationGuardCapability(
  runtimeTarget: RuntimeClientTarget,
  server: NoteOwnerDisplay['server']
): boolean {
  if (runtimeTarget.kind !== 'environment') {
    return true
  }
  if (!server) {
    return false
  }
  const { environmentId } = runtimeTarget
  const pairingId = runtimeEnvironmentPairingId(environmentId)
  if (pairingId === null) {
    return false
  }
  const statuses = readAppRuntimeStatuses()
  const entry = statuses.get(environmentId)
  if (!entry?.status) {
    return false
  }
  if (
    entry.snapshot &&
    (entry.snapshot.retired ||
      entry.snapshot.verification !== 'verified' ||
      entry.snapshot.pairingRevision !== server.pairingRevision)
  ) {
    return false
  }
  const relayed = parseRelayedWslHostEnvironmentId(environmentId)
  if (relayed !== null) {
    const parent = statuses.get(relayed.pairedEnvironmentId)
    if (
      !parent?.snapshot ||
      parent.snapshot.retired ||
      parent.snapshot.verification !== 'verified' ||
      parent.snapshot.pairingRevision !== server.pairingRevision ||
      !hasRelayTerminalGuardCapability(parent.snapshot.status?.capabilities)
    ) {
      return false
    }
  }
  return (
    entry.status.runtimeId === server.runtimeId &&
    entry.status.capabilities?.includes(TERMINAL_SEND_INCARNATION_GUARD_RUNTIME_CAPABILITY) === true
  )
}

export function buildGuardedTerminalHostBinding(
  share: OwnedWindowShare,
  server: NoteOwnerDisplay['server']
): GuardedTerminalHostBinding {
  if (share.runtimeTarget.kind !== 'environment' || !server) {
    return { kind: 'local' }
  }
  return {
    kind: 'environment',
    environmentId: share.runtimeTarget.environmentId,
    pairingId: share.pairingId,
    expectedRegistration: share.registration,
    expectedEnvironmentPairingRevision: server.pairingRevision,
    expectedEnvironmentRuntimeId: server.runtimeId
  }
}

const TERMINAL_NOT_EXECUTED_REASONS: Partial<
  Record<ActiveAgentNotesSendResult['status'], WindowReplyRefusal['reason']>
> = {
  empty: 'invalid_request',
  'no-active-terminal': 'binding_changed',
  'no-agent': 'forbidden',
  permission: 'forbidden',
  'approval-unseen': 'forbidden',
  'host-update-required': 'unsupported',
  'not-ready': 'busy',
  'not-writable': 'window_unavailable'
}

export function mapTerminalNotExecutedStatus(
  result: ActiveAgentNotesSendResult,
  isInstalled: () => boolean,
  expiresAt: number
): WindowReplyRefusal['reason'] {
  const direct = TERMINAL_NOT_EXECUTED_REASONS[result.status]
  if (direct) {
    return direct
  }
  if (result.status === 'status-unavailable') {
    if (!isInstalled()) {
      return 'cancelled'
    }
    return Date.now() >= expiresAt || result.code === 'runtime-timeout'
      ? 'timeout'
      : 'window_unavailable'
  }
  return 'window_unavailable'
}
