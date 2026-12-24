import type { RemoteRuntimeSharedControlConnection } from '../../../../shared/remote-runtime/control/remote-runtime-shared-control-connection'
import type { KnownRuntimeEnvironment } from '../../../../shared/remote-runtime/host-catalog/runtime-environments'
import { RemoteRuntimeClientError } from '../../../../shared/remote-runtime/remote-runtime-client-error'
import { RUNTIME_CLIENT_RELAY_RUNTIME_CAPABILITY } from '../../../../shared/remote-runtime/relay/mobile-desktop-relay-contract'
import {
  relayedWslExecutionHost,
  type RelayedWslHostTarget
} from '../../../../shared/remote-runtime/relay/relayed-wsl-host-id'
import type {
  RuntimeOrchestrationEnvelope,
  RuntimeRpcResponse
} from '../../../../shared/remote-runtime/rpc/runtime-rpc-envelope'
import { hasRelayTerminalGuardCapability } from '../../../../shared/terminal/runtime-policy/relay-terminal-guard'
import { englishTranslate } from '../../../../shared/i18n/english-translate'
import { getRuntimeDesktopSurface } from '../../../runtime/construction/runtime-desktop-surface'
import { getRuntimeEnvironmentStatusSnapshot } from '../connections/runtime-environment-request-connections'
import { runtimeEnvironmentChangedFailure } from '../requests/runtime-environment-revision-guard'
import { relayedWslHostRuntimeMatches } from './relayed-wsl-host-runtime-ids'

type RelayedTerminalGuardCall = {
  method: string
  params?: unknown
  expectedEnvironmentRuntimeId?: string
  signal?: AbortSignal
}

export type ParentRelayGuardConnection = Pick<RemoteRuntimeSharedControlConnection, 'isReady'> & {
  readonly socketGeneration: Pick<RemoteRuntimeSharedControlConnection['socketGeneration'], 'peek'>
  request: <TResult>(
    method: string,
    params: unknown,
    timeoutMs: number,
    envelope?: RuntimeOrchestrationEnvelope,
    signal?: AbortSignal,
    send?: { beforeSend?: () => void; idlePassive?: boolean }
  ) => Promise<RuntimeRpcResponse<TResult>>
}

type VerifiedParentGuard = { readonly socketGeneration: number; readonly supported: boolean }
const verifiedParentByConnection = new WeakMap<ParentRelayGuardConnection, VerifiedParentGuard>()

export type RelayedTerminalGuardPreparation =
  | {
      readonly ok: true
      readonly expectedRelayedRuntimeId?: string
      readonly beforeSend?: () => void
    }
  | { readonly ok: false; readonly response: RuntimeRpcResponse<never> }

function hasExpectedIncarnationId(params: unknown): boolean {
  return (
    typeof params === 'object' &&
    params !== null &&
    'expectedIncarnationId' in params &&
    params.expectedIncarnationId !== undefined
  )
}

function parentSnapshotSupportsRelayedTerminalGuard(pairedEnvironmentId: string): boolean {
  const snapshot = getRuntimeEnvironmentStatusSnapshot(pairedEnvironmentId)
  return (
    snapshot?.verification === 'verified' &&
    !snapshot.retired &&
    hasRelayTerminalGuardCapability(snapshot.status?.capabilities)
  )
}

function readStatusCapabilities(result: unknown): readonly string[] | null {
  if (typeof result !== 'object' || result === null || !('capabilities' in result)) {
    return null
  }
  const { capabilities } = result
  if (!Array.isArray(capabilities) || !capabilities.every((cap) => typeof cap === 'string')) {
    return null
  }
  return capabilities
}

function isVerifiableParentConnection(
  connection: Partial<ParentRelayGuardConnection>
): connection is ParentRelayGuardConnection {
  return (
    typeof connection.isReady === 'function' &&
    typeof connection.socketGeneration?.peek === 'function' &&
    typeof connection.request === 'function'
  )
}

function hasVerifiedParentRelayTerminalGuard(
  connection: ParentRelayGuardConnection,
  socketGeneration: number
): boolean {
  const cached = verifiedParentByConnection.get(connection)
  return cached?.socketGeneration === socketGeneration && cached.supported
}

type ParentConnectionGuardVerification =
  | {
      readonly ok: true
      readonly connection: ParentRelayGuardConnection
      readonly socketGeneration: number
    }
  | { readonly ok: false; readonly reason: 'missing_capability' | 'connection_changed' }

/** Verify relay terminal-guard support directly on the forwarding parent socket and bind it to
 *  the live socketGeneration so reconnecting to an older parent cannot reuse stale snapshot proof. */
async function verifyParentRelayGuardOnConnection(
  connection: Partial<ParentRelayGuardConnection>,
  options: { timeoutMs: number; signal?: AbortSignal }
): Promise<ParentConnectionGuardVerification> {
  if (!isVerifiableParentConnection(connection)) {
    return { ok: false, reason: 'connection_changed' }
  }
  const currentGeneration = connection.socketGeneration.peek()
  if (connection.isReady() && currentGeneration > 0) {
    const cached = verifiedParentByConnection.get(connection)
    if (cached?.socketGeneration === currentGeneration) {
      return cached.supported
        ? { ok: true, connection, socketGeneration: currentGeneration }
        : { ok: false, reason: 'missing_capability' }
    }
  }
  const probeGeneration = { current: 0 }
  let status: RuntimeRpcResponse<unknown>
  try {
    status = await connection.request(
      'status.get',
      undefined,
      options.timeoutMs,
      undefined,
      options.signal,
      {
        idlePassive: true,
        beforeSend: () => {
          probeGeneration.current = connection.socketGeneration.peek()
        }
      }
    )
  } catch (error) {
    if (options.signal?.aborted) {
      throw error
    }
    return { ok: false, reason: 'connection_changed' }
  }
  const verifiedGeneration = probeGeneration.current
  if (
    !status.ok ||
    verifiedGeneration <= 0 ||
    !connection.isReady() ||
    connection.socketGeneration.peek() !== verifiedGeneration
  ) {
    return { ok: false, reason: 'connection_changed' }
  }
  const capabilities = readStatusCapabilities(status.result)
  if (capabilities === null) {
    return { ok: false, reason: 'connection_changed' }
  }
  const supported =
    capabilities.includes(RUNTIME_CLIENT_RELAY_RUNTIME_CAPABILITY) &&
    hasRelayTerminalGuardCapability(capabilities)
  verifiedParentByConnection.set(connection, { socketGeneration: verifiedGeneration, supported })
  return supported
    ? { ok: true, connection, socketGeneration: verifiedGeneration }
    : { ok: false, reason: 'missing_capability' }
}

function parentNeedsTerminalGuardUpdateMessage(): string {
  const translate = getRuntimeDesktopSurface().translateNotification ?? englishTranslate
  return translate(
    'relayedWsl.errors.computerNeedsTerminalGuardUpdate',
    'Update Orca on the computer this WSL host runs on to send to this terminal.'
  )
}

function parentNeedsTerminalGuardUpdateFailure(
  environment: Pick<KnownRuntimeEnvironment, 'runtimeId'>,
  method: string
): RelayedTerminalGuardPreparation {
  return {
    ok: false,
    response: {
      id: method,
      ok: false,
      error: { code: 'runtime_compat_block', message: parentNeedsTerminalGuardUpdateMessage() },
      _meta: { runtimeId: environment.runtimeId }
    }
  }
}

function requiresRelayedTerminalRuntimeGuard(call: RelayedTerminalGuardCall): boolean {
  if (call.method === 'terminal.send') {
    return hasExpectedIncarnationId(call.params) || call.expectedEnvironmentRuntimeId !== undefined
  }
  return call.method === 'terminal.agentStatus' && hasExpectedIncarnationId(call.params)
}

function shouldPinRelayedTerminalRuntimeWhenSupported(call: RelayedTerminalGuardCall): boolean {
  return (
    (call.method === 'terminal.list' || call.method === 'terminal.agentStatus') &&
    call.expectedEnvironmentRuntimeId !== undefined
  )
}

/** Require proven parent relay terminal-guard support and forward expectedRuntimeId for guarded
 *  terminal calls; keep unfenced, non-terminal, and legacy same-window calls unchanged. */
export async function prepareRelayedWslTerminalGuard(
  target: RelayedWslHostTarget,
  environment: Pick<KnownRuntimeEnvironment, 'runtimeId'>,
  connection: Partial<ParentRelayGuardConnection>,
  call: RelayedTerminalGuardCall,
  timeoutMs: number
): Promise<RelayedTerminalGuardPreparation> {
  if (requiresRelayedTerminalRuntimeGuard(call)) {
    if (!parentSnapshotSupportsRelayedTerminalGuard(target.pairedEnvironmentId)) {
      return parentNeedsTerminalGuardUpdateFailure(environment, call.method)
    }
    const pinnedRuntimeId = call.expectedEnvironmentRuntimeId?.trim()
    if (!pinnedRuntimeId) {
      return {
        ok: false,
        response: runtimeEnvironmentChangedFailure(environment, call.method)
      }
    }
    const verified = await verifyParentRelayGuardOnConnection(connection, {
      timeoutMs,
      signal: call.signal
    })
    if (!verified.ok) {
      return verified.reason === 'missing_capability'
        ? parentNeedsTerminalGuardUpdateFailure(environment, call.method)
        : { ok: false, response: runtimeEnvironmentChangedFailure(environment, call.method) }
    }
    const { connection: verifiedConnection, socketGeneration: verifiedGeneration } = verified
    return {
      ok: true,
      expectedRelayedRuntimeId: pinnedRuntimeId,
      beforeSend: () => {
        if (
          !verifiedConnection.isReady() ||
          verifiedConnection.socketGeneration.peek() !== verifiedGeneration ||
          !hasVerifiedParentRelayTerminalGuard(verifiedConnection, verifiedGeneration)
        ) {
          throw new RemoteRuntimeClientError(
            'runtime_environment_changed',
            'Parent relay connection changed before sending; refresh and try again'
          )
        }
        if (!parentSnapshotSupportsRelayedTerminalGuard(target.pairedEnvironmentId)) {
          throw new RemoteRuntimeClientError(
            'runtime_compat_block',
            parentNeedsTerminalGuardUpdateMessage()
          )
        }
        if (!relayedWslHostRuntimeMatches(target, pinnedRuntimeId)) {
          throw new RemoteRuntimeClientError(
            'runtime_environment_changed',
            'Runtime environment identity changed; refresh and try again'
          )
        }
      }
    }
  }
  if (shouldPinRelayedTerminalRuntimeWhenSupported(call)) {
    const pinnedRuntimeId = call.expectedEnvironmentRuntimeId?.trim()
    if (pinnedRuntimeId && parentSnapshotSupportsRelayedTerminalGuard(target.pairedEnvironmentId)) {
      const verified = await verifyParentRelayGuardOnConnection(connection, {
        timeoutMs,
        signal: call.signal
      })
      if (verified.ok) {
        return { ok: true, expectedRelayedRuntimeId: pinnedRuntimeId }
      }
    }
  }
  return { ok: true }
}

export function relayedWslGuardEnvelope(
  target: RelayedWslHostTarget,
  orchestrationRequestId: string | undefined,
  expectedRelayedRuntimeId: string | undefined
): RuntimeOrchestrationEnvelope {
  return {
    executionHost: relayedWslExecutionHost(target),
    ...(orchestrationRequestId ? { orchestrationRequestId } : {}),
    ...(expectedRelayedRuntimeId ? { expectedRelayedRuntimeId } : {})
  }
}

/** Preserve structured guard codes across Electron IPC when beforeSend refuses mid-connect. */
export function relayedWslGuardErrorResponse<TResult>(
  error: unknown,
  method: string,
  environment: Pick<KnownRuntimeEnvironment, 'runtimeId'>
): RuntimeRpcResponse<TResult> | null {
  if (
    !(error instanceof RemoteRuntimeClientError) ||
    (error.code !== 'runtime_compat_block' && error.code !== 'runtime_environment_changed')
  ) {
    return null
  }
  return {
    id: method,
    ok: false,
    error: { code: error.code, message: error.message },
    _meta: { runtimeId: environment.runtimeId }
  }
}
