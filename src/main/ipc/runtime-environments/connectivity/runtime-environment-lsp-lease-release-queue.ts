import { normalizeLspUriForMatch } from '../../../../shared/lsp/uri-mapping/lsp-document-uri-codec'
import type { RuntimeRpcResponse } from '../../../../shared/remote-runtime/rpc/runtime-rpc-envelope'
import { callRuntimeEnvironment } from '../requests/runtime-environment-transport-routing'

const MAX_PENDING_RETIRED_PER_ENVIRONMENT = 64
const senderDocumentQueues = new Map<string, Promise<void>>()

export function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function acquireSenderDocumentTurn(
  senderId: number,
  selector: string | undefined,
  rawParams: unknown
): { waitTurn: () => Promise<void>; releaseTurn: () => void } {
  if (
    !selector ||
    !isPlainObjectRecord(rawParams) ||
    typeof rawParams.documentUri !== 'string' ||
    rawParams.syncKind === 'await'
  ) {
    return { waitTurn: () => Promise.resolve(), releaseTurn: () => {} }
  }
  const key = `${senderId}\0${selector}\0${normalizeLspUriForMatch(rawParams.documentUri)}`
  const prev = senderDocumentQueues.get(key) ?? Promise.resolve()
  let released = false
  let resolveNext!: () => void
  const current = new Promise<void>((resolve) => {
    resolveNext = resolve
  })
  const tail = prev.then(
    () => current,
    () => current
  )
  senderDocumentQueues.set(key, tail)
  return {
    waitTurn: () => prev,
    releaseTurn: () => {
      if (!released) {
        released = true
        resolveNext()
        if (senderDocumentQueues.get(key) === tail) {
          senderDocumentQueues.delete(key)
        }
      }
    }
  }
}

const NON_RETRYABLE_RELEASE_CODES = new Set([
  'method_not_found',
  'invalid_argument',
  'forbidden',
  'runtime_environment_changed'
])
const pendingRetiredByEnvironment = new Map<string, Set<string>>()

function enqueuePendingRetired(environmentId: string, clientInstanceId: string): void {
  let pending = pendingRetiredByEnvironment.get(environmentId)
  if (!pending) {
    pending = new Set()
    pendingRetiredByEnvironment.set(environmentId, pending)
  }
  if (pending.size >= MAX_PENDING_RETIRED_PER_ENVIRONMENT) {
    const oldest = pending.values().next().value
    if (oldest !== undefined) {
      pending.delete(oldest)
    }
  }
  pending.add(clientInstanceId)
}

function defaultLeaseReleaseCall(
  userDataPath: string,
  environmentId: string,
  clientInstanceId: string
): Promise<RuntimeRpcResponse<unknown>> {
  return callRuntimeEnvironment(
    userDataPath,
    environmentId,
    'lsp.releaseClientLeases',
    { clientInstanceId },
    5_000,
    undefined,
    undefined,
    { background: true, wake: false }
  )
}

export function dispatchRemoteLeaseRelease(
  userDataPath: string,
  environmentId: string,
  clientInstanceId: string
): void {
  void defaultLeaseReleaseCall(userDataPath, environmentId, clientInstanceId).then(
    (response) => {
      if (!response.ok && !NON_RETRYABLE_RELEASE_CODES.has(response.error.code)) {
        enqueuePendingRetired(environmentId, clientInstanceId)
      }
    },
    () => {
      enqueuePendingRetired(environmentId, clientInstanceId)
    }
  )
}

export function hasPendingRetiredForEnvironment(environmentId: string): boolean {
  return pendingRetiredByEnvironment.has(environmentId)
}

export function flushPendingRetiredForEnvironment(
  userDataPath: string,
  environmentId: string
): void {
  const pending = pendingRetiredByEnvironment.get(environmentId)
  if (!pending || pending.size === 0) {
    return
  }
  const batch = Array.from(pending)
  pending.clear()
  pendingRetiredByEnvironment.delete(environmentId)
  for (const retiredInstanceId of batch) {
    dispatchRemoteLeaseRelease(userDataPath, environmentId, retiredInstanceId)
  }
}
