import type { RuntimeClientTarget } from '../../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import type { RuntimeEnvironmentStatus } from '../../../../../../shared/remote-runtime/host-status/runtime-host-status'
import type { RuntimeRpcSuccess } from '../../../../../../shared/remote-runtime/rpc/runtime-rpc-envelope'
import type { RuntimeStatus } from '../../../../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import type { RuntimeTerminalSend } from '../../../../../../shared/terminal/runtime/runtime-terminal-send-contract'
import { TERMINAL_SEND_INCARNATION_GUARD_RUNTIME_CAPABILITY } from '../../../../../../shared/terminal/runtime-policy/terminal-runtime-capabilities'
import { callRuntimeRpc, callRuntimeRpcResponse } from '@/runtime/rpc/calls/runtime-rpc-call'
import {
  markRuntimeEnvironmentCompatible,
  observedRuntimeEnvironmentRuntimeId
} from '@/runtime/rpc/compatibility/runtime-compatibility-cache'
import {
  assertRuntimeStatusCompatible,
  isRuntimeStatusCompatible
} from '@/runtime/rpc/compatibility/runtime-protocol-compat'
import {
  captureRuntimeEnvironmentRequestRevision,
  getRuntimeEnvironmentRegistration,
  getRuntimeEnvironmentRevision,
  type RuntimeEnvironmentRegistration
} from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import { runtimeEnvironmentPairingId } from '@/runtime/hosts/teammate-views/teammate-view-environment'
import { readAppRuntimeStatuses } from '@/store/slices/runtime-status/views/app-runtime-status-binding'
import type { ActiveAgentNotesSendResult } from './active-agent-note-send-result'
import { runtimeFailureFallbackCode } from './active-agent-note-send-diagnostics'

export type GuardedTerminalHostBinding =
  | { readonly kind: 'local' }
  | {
      readonly kind: 'environment'
      readonly environmentId: string
      readonly pairingId: string | null
      readonly expectedRegistration: RuntimeEnvironmentRegistration | undefined
      readonly expectedEnvironmentPairingRevision: number | undefined
      readonly expectedEnvironmentRuntimeId: string
    }

export type GuardedTerminalHostBindingResolution =
  | { readonly ok: true; readonly binding: GuardedTerminalHostBinding }
  | { readonly ok: false; readonly result: ActiveAgentNotesSendResult }

const MISSING_GUARD: ActiveAgentNotesSendResult = {
  status: 'host-update-required',
  code: 'host-send-incarnation-guard-missing'
}
const UNVERIFIABLE_STATUS: ActiveAgentNotesSendResult = {
  status: 'status-unavailable',
  code: 'runtime-unverifiable'
}

export function createGuardedHostChangedError(): Error & { code: string } {
  return Object.assign(new Error('Runtime environment identity changed; refresh and try again'), {
    code: 'runtime_environment_changed'
  })
}

function isRetiredOrBlocked(entry: RuntimeEnvironmentStatus | undefined): boolean {
  return Boolean(
    entry?.snapshot && (entry.snapshot.retired || entry.snapshot.verification === 'blocked')
  )
}

function isEnvironmentHostRevoked(environmentId: string, pairingId: string | null): boolean {
  const statuses = readAppRuntimeStatuses()
  return (
    isRetiredOrBlocked(statuses.get(environmentId)) ||
    (pairingId !== null &&
      pairingId !== environmentId &&
      isRetiredOrBlocked(statuses.get(pairingId)))
  )
}

function readCurrentVerifiedHostStatus(
  entry: RuntimeEnvironmentStatus | undefined,
  expectedPairingRevision: number | undefined
): RuntimeStatus | null {
  if (!entry?.status) {
    return null
  }
  const { snapshot } = entry
  if (
    snapshot &&
    (snapshot.retired ||
      snapshot.verification !== 'verified' ||
      (expectedPairingRevision !== undefined &&
        snapshot.pairingRevision !== expectedPairingRevision))
  ) {
    return null
  }
  return entry.status
}

function hasIncarnationGuardCapability(status: RuntimeStatus): boolean {
  return status.capabilities?.includes(TERMINAL_SEND_INCARNATION_GUARD_RUNTIME_CAPABILITY) === true
}

export function hostBindingMatchesTarget(
  binding: GuardedTerminalHostBinding | undefined,
  runtimeTarget: RuntimeClientTarget
): binding is GuardedTerminalHostBinding {
  return binding
    ? binding.kind === 'local'
      ? runtimeTarget.kind === 'local'
      : runtimeTarget.kind === 'environment' &&
        binding.environmentId === runtimeTarget.environmentId
    : false
}

/** Resolve and pin a single verified runtimeId + pairingRevision with incarnation-guard capability. */
export async function resolveGuardedTerminalHostBinding(
  runtimeTarget: RuntimeClientTarget,
  options: {
    timeoutMs: number
    incarnationGuardEnvironmentIds?: ReadonlySet<string>
  }
): Promise<GuardedTerminalHostBindingResolution> {
  if (runtimeTarget.kind !== 'environment') {
    return { ok: true, binding: { kind: 'local' } }
  }
  const { environmentId } = runtimeTarget
  if (
    options.incarnationGuardEnvironmentIds !== undefined &&
    !options.incarnationGuardEnvironmentIds.has(environmentId)
  ) {
    return { ok: false, result: MISSING_GUARD }
  }
  const pairingId = runtimeEnvironmentPairingId(environmentId)
  if (isEnvironmentHostRevoked(environmentId, pairingId)) {
    return { ok: false, result: UNVERIFIABLE_STATUS }
  }
  const capturedRegistration = pairingId ? getRuntimeEnvironmentRegistration(pairingId) : undefined
  const capturedRevision = pairingId
    ? captureRuntimeEnvironmentRequestRevision(pairingId)
    : undefined
  const entry = readAppRuntimeStatuses().get(environmentId)
  const verifiedStatus = readCurrentVerifiedHostStatus(entry, capturedRevision)
  const observedRuntimeId = observedRuntimeEnvironmentRuntimeId(environmentId)
  if (
    verifiedStatus &&
    (observedRuntimeId === undefined || observedRuntimeId === verifiedStatus.runtimeId)
  ) {
    if (!hasIncarnationGuardCapability(verifiedStatus)) {
      return { ok: false, result: MISSING_GUARD }
    }
    const runtimeId = verifiedStatus.runtimeId?.trim()
    if (runtimeId && isRuntimeStatusCompatible(verifiedStatus)) {
      return {
        ok: true,
        binding: {
          kind: 'environment',
          environmentId,
          pairingId,
          expectedRegistration: capturedRegistration,
          expectedEnvironmentPairingRevision: capturedRevision ?? entry?.snapshot?.pairingRevision,
          expectedEnvironmentRuntimeId: runtimeId
        }
      }
    }
  }
  try {
    const response = await callRuntimeRpcResponse<RuntimeStatus>(
      runtimeTarget,
      'status.get',
      undefined,
      {
        timeoutMs: options.timeoutMs,
        expectedEnvironmentPairingRevision: capturedRevision,
        skipCompatibilityCheck: true
      }
    )
    const status = response.result
    assertRuntimeStatusCompatible(status)
    const runtimeId = status.runtimeId?.trim()
    const revisionAfterProbe = pairingId ? getRuntimeEnvironmentRevision(pairingId) : undefined
    const registrationAfterProbe = pairingId
      ? getRuntimeEnvironmentRegistration(pairingId)
      : undefined
    if (
      !runtimeId ||
      response._meta.runtimeId !== runtimeId ||
      (capturedRegistration !== undefined && registrationAfterProbe !== capturedRegistration) ||
      (capturedRevision !== undefined &&
        revisionAfterProbe !== undefined &&
        revisionAfterProbe !== capturedRevision)
    ) {
      return { ok: false, result: UNVERIFIABLE_STATUS }
    }
    if (!hasIncarnationGuardCapability(status)) {
      return { ok: false, result: MISSING_GUARD }
    }
    markRuntimeEnvironmentCompatible(environmentId, status)
    return {
      ok: true,
      binding: {
        kind: 'environment',
        environmentId,
        pairingId,
        expectedRegistration: capturedRegistration ?? registrationAfterProbe,
        expectedEnvironmentPairingRevision: capturedRevision ?? revisionAfterProbe,
        expectedEnvironmentRuntimeId: runtimeId
      }
    }
  } catch (error) {
    return {
      ok: false,
      result: { status: 'status-unavailable', code: runtimeFailureFallbackCode(error) }
    }
  }
}

export function assertGuardedTerminalHostBindingCurrent(binding: GuardedTerminalHostBinding): void {
  if (binding.kind !== 'environment') {
    return
  }
  const { environmentId, pairingId, expectedRegistration, expectedEnvironmentPairingRevision } =
    binding
  const expectedRuntimeId = binding.expectedEnvironmentRuntimeId
  if (
    pairingId !== null &&
    ((expectedRegistration !== undefined &&
      getRuntimeEnvironmentRegistration(pairingId) !== expectedRegistration) ||
      (expectedEnvironmentPairingRevision !== undefined &&
        getRuntimeEnvironmentRevision(pairingId) !== undefined &&
        getRuntimeEnvironmentRevision(pairingId) !== expectedEnvironmentPairingRevision))
  ) {
    throw createGuardedHostChangedError()
  }
  if (isEnvironmentHostRevoked(environmentId, pairingId)) {
    throw createGuardedHostChangedError()
  }
  const currentStatus = readCurrentVerifiedHostStatus(
    readAppRuntimeStatuses().get(environmentId),
    expectedEnvironmentPairingRevision
  )
  const observedRuntimeId = observedRuntimeEnvironmentRuntimeId(environmentId)
  if (
    (currentStatus &&
      (currentStatus.runtimeId !== expectedRuntimeId ||
        !hasIncarnationGuardCapability(currentStatus))) ||
    (observedRuntimeId !== undefined && observedRuntimeId !== expectedRuntimeId)
  ) {
    throw createGuardedHostChangedError()
  }
}

export function guardedHostRpcOptions(
  binding: GuardedTerminalHostBinding | undefined,
  callerBeforeSend?: () => void
): {
  expectedEnvironmentPairingRevision?: number
  expectedEnvironmentRuntimeId?: string
  skipCompatibilityCheck?: boolean
  beforeSend?: () => void
} {
  if (!binding || binding.kind !== 'environment') {
    return callerBeforeSend ? { beforeSend: callerBeforeSend } : {}
  }
  return {
    expectedEnvironmentPairingRevision: binding.expectedEnvironmentPairingRevision,
    expectedEnvironmentRuntimeId: binding.expectedEnvironmentRuntimeId,
    skipCompatibilityCheck: true,
    beforeSend: () => {
      assertGuardedTerminalHostBindingCurrent(binding)
      callerBeforeSend?.()
    }
  }
}

export function matchesGuardedHostResponseRuntime<T>(
  binding: GuardedTerminalHostBinding | undefined,
  response: RuntimeRpcSuccess<T>
): boolean {
  return (
    !binding ||
    binding.kind !== 'environment' ||
    response._meta.runtimeId === binding.expectedEnvironmentRuntimeId
  )
}

export async function sendGuardedTerminalRpc(
  runtimeTarget: Parameters<typeof callRuntimeRpc>[0],
  params: Record<string, unknown>,
  timeoutMs: number,
  hostBinding: GuardedTerminalHostBinding | undefined,
  requireFencedResponse: boolean
): Promise<{ runtimeMismatch: true } | { runtimeMismatch: false; send: RuntimeTerminalSend }> {
  if (!requireFencedResponse) {
    const { send } = await callRuntimeRpc<{ send: RuntimeTerminalSend }>(
      runtimeTarget,
      'terminal.send',
      params,
      { timeoutMs }
    )
    return { runtimeMismatch: false, send }
  }
  const response = await callRuntimeRpcResponse<{ send: RuntimeTerminalSend }>(
    runtimeTarget,
    'terminal.send',
    params,
    { timeoutMs, ...guardedHostRpcOptions(hostBinding) }
  )
  return matchesGuardedHostResponseRuntime(hostBinding, response)
    ? { runtimeMismatch: false, send: response.result.send }
    : { runtimeMismatch: true }
}
