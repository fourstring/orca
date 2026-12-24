import type { RuntimeRpcFailure } from '../../../../shared/remote-runtime/rpc/runtime-rpc-envelope'
import {
  flushPendingRetiredForEnvironment,
  isPlainObjectRecord
} from './runtime-environment-lsp-lease-release-queue'

export { flushPendingRetiredForEnvironment }

export type StampedRemoteLspDispatch =
  | { ok: true; params: unknown; releaseIfRetiredMidFlight: () => void }
  | { ok: false; response: RuntimeRpcFailure }

export type CapturedRemoteLspSenderLease = {
  readonly senderId: number
  readonly generation: number
  readonly clientInstanceId: string
  isCurrent: () => boolean
  assertCurrentForSend: () => void
  waitTurn: () => Promise<void>
  releaseTurn: () => void
  stampBeforeDispatch: (
    canonicalEnvironmentId: string,
    method: string,
    params: unknown
  ) => StampedRemoteLspDispatch
}

/** Strips any renderer-supplied `clientInstanceId` so only Main's sender-bound generation is stamped. */
export function sanitizeInboundRemoteLspLeaseParams(method: string, params: unknown): unknown {
  if (
    method !== 'lsp.syncDocument' ||
    !isPlainObjectRecord(params) ||
    !('clientInstanceId' in params)
  ) {
    return params
  }
  const copy = { ...params }
  delete copy.clientInstanceId
  return copy
}

/**
 * Pure plain-Node outbound dispatch helper (no Electron imports).
 * - `capturedLspLease === undefined`: internal non-renderer RPC; flushes retired leases without mutating params.
 * - `capturedLspLease === null`: renderer IPC without an active sync lease; strips untrusted `clientInstanceId`.
 * - `capturedLspLease`: pre-await captured renderer lease; re-verifies generation and stamps `clientInstanceId`.
 */
export function prepareRemoteLspOutboundDispatch(
  userDataPath: string,
  canonicalEnvironmentId: string,
  method: string,
  rawParams: unknown,
  capturedLspLease?: CapturedRemoteLspSenderLease | null
): StampedRemoteLspDispatch {
  flushPendingRetiredForEnvironment(userDataPath, canonicalEnvironmentId)
  if (capturedLspLease === undefined) {
    return { ok: true, params: rawParams, releaseIfRetiredMidFlight: () => {} }
  }
  const sanitized = sanitizeInboundRemoteLspLeaseParams(method, rawParams)
  return capturedLspLease
    ? capturedLspLease.stampBeforeDispatch(canonicalEnvironmentId, method, sanitized)
    : { ok: true, params: sanitized, releaseIfRetiredMidFlight: () => {} }
}
