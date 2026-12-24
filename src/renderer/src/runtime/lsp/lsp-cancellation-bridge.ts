import { getHostOperationOwnership } from '../../../../shared/execution-host/host-operation-ownership'
import type { RuntimeRpcResponse } from '../../../../shared/remote-runtime/rpc/runtime-rpc-envelope'
import {
  createRuntimeRpcAbortError,
  RuntimeRpcDeadlineError
} from '../rpc/calls/abortable-runtime-environment-call'
import { HostRouteUnverifiableError } from '../rpc/calls/host-route-call'
import { callRuntimeRpc } from '../rpc/calls/runtime-rpc-call'
import { RuntimeRpcCallError } from '../rpc/calls/runtime-rpc-result'
import {
  captureHostIdentityFence,
  isHostIdentityFenceCurrent,
  type HostIdentityFence
} from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import {
  createClientDocumentSendQueue,
  LspSyncSkippedBeforeSendError,
  type ClientDocumentSendQueue,
  type ReplayWireGuard
} from './lsp-document-wire-send-queue'

export {
  createClientDocumentSendQueue,
  LspSyncSkippedBeforeSendError,
  type ClientDocumentSendQueue,
  type ReplayWireGuard
}

/** Monaco-compatible cancellation token contract without importing monaco-editor into runtime. */
export type LspCancellationToken = {
  readonly isCancellationRequested: boolean
  onCancellationRequested(listener: () => void): { dispose(): void }
}

export type LspRequestCallOptions = {
  token?: LspCancellationToken
  signal?: AbortSignal
  preSendSignal?: AbortSignal
  expectedFence?: HostIdentityFence
  beforeWireSend?: () => void
  onWireDispatched?: (wireSendSeq: number) => void
  replayGuard?: ReplayWireGuard
  timeoutMs?: number
  /** Optional ready serverIds subset to query in order without fanning out to unsynced sessions. */
  targetServerIds?: readonly string[]
}

export type LspHostRouteCaller = <TResult>(
  route: HostRoute,
  method: string,
  params?: unknown,
  options?: { timeoutMs?: number; signal?: AbortSignal }
) => Promise<TResult>

export type LspAbortBridge = {
  signal: AbortSignal
  dispose: () => void
}

export function bridgeLspCancellation(options?: {
  token?: LspCancellationToken
  signal?: AbortSignal
}): LspAbortBridge {
  const controller = new AbortController()
  const { token, signal } = options ?? {}
  if (token?.isCancellationRequested || signal?.aborted) {
    controller.abort()
    return { signal: controller.signal, dispose: () => {} }
  }
  let disposed = false
  const abort = (): void => {
    if (!controller.signal.aborted) {
      controller.abort()
    }
  }
  const tokenListener = token?.onCancellationRequested(abort)
  signal?.addEventListener('abort', abort, { once: true })
  return {
    signal: controller.signal,
    dispose: () => {
      if (disposed) {
        return
      }
      disposed = true
      tokenListener?.dispose()
      signal?.removeEventListener('abort', abort)
    }
  }
}

async function callAbortableLocalRuntime<TResult>(
  method: string,
  params: unknown,
  signal: AbortSignal,
  timeoutMs?: number
): Promise<TResult> {
  if (signal.aborted) {
    throw createRuntimeRpcAbortError()
  }
  const subscribe = window.api.runtime.subscribe
  // Local runtime:call has no cancel signal; subscribe/unsubscribe aborts main's AbortController -> $/cancelRequest.
  const envelope = await new Promise<RuntimeRpcResponse<TResult>>((resolve, reject) => {
    let handle: { unsubscribe: () => void } | null = null
    let settled = false
    const deadline =
      timeoutMs === undefined
        ? null
        : setTimeout(() => finish(() => reject(new RuntimeRpcDeadlineError(method))), timeoutMs)
    const finish = (complete: () => void): void => {
      if (settled) {
        return
      }
      settled = true
      if (deadline !== null) {
        clearTimeout(deadline)
      }
      signal.removeEventListener('abort', onAbort)
      handle?.unsubscribe()
      complete()
    }
    const onAbort = (): void => finish(() => reject(createRuntimeRpcAbortError()))
    signal.addEventListener('abort', onAbort, { once: true })
    void subscribe({ method, params }, (response) => {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: runtime.subscribe callback receives the untyped RuntimeRpcResponse envelope for `method`
      finish(() => resolve(response as RuntimeRpcResponse<TResult>))
    })
      .then((subscription) => {
        handle = subscription
        if (settled) {
          subscription.unsubscribe()
        }
      })
      .catch((error) => finish(() => reject(error)))
  })
  if (!envelope.ok) {
    throw new RuntimeRpcCallError(envelope, { kind: 'local' })
  }
  return envelope.result
}

function withClientRpcDeadline<T>(
  promise: Promise<T>,
  timeoutMs: number | undefined,
  method: string
): Promise<T> {
  if (timeoutMs === undefined) {
    return promise
  }
  let timer: ReturnType<typeof setTimeout> | null = null
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new RuntimeRpcDeadlineError(method)), timeoutMs)
  })
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== null) {
      clearTimeout(timer)
    }
  })
}

export async function callFencedLspHostRoute<TResult>(
  route: HostRoute,
  method: string,
  params: unknown,
  options: LspRequestCallOptions = {},
  customCaller?: LspHostRouteCaller
): Promise<TResult> {
  const ownership = getHostOperationOwnership(method)
  if (ownership === null || ownership === 'client') {
    throw new Error(`${method} is not a host-owned operation`)
  }
  const hasCancellation = Boolean(options.token || options.signal)
  const bridge = hasCancellation ? bridgeLspCancellation(options) : null
  if (bridge?.signal.aborted) {
    bridge.dispose()
    throw createRuntimeRpcAbortError()
  }
  if (options.preSendSignal?.aborted) {
    bridge?.dispose()
    throw createRuntimeRpcAbortError()
  }
  const fence = options.expectedFence ?? captureHostIdentityFence(route)
  if (!isHostIdentityFenceCurrent(fence)) {
    bridge?.dispose()
    throw new HostRouteUnverifiableError(method)
  }
  let preSendController: AbortController | null = null
  let preSendTimer: ReturnType<typeof setTimeout> | null = null
  let onPreSendAbort: (() => void) | null = null
  let preSendTimedOut = false
  if (!bridge && (options.preSendSignal || options.timeoutMs !== undefined)) {
    preSendController = new AbortController()
    if (options.preSendSignal) {
      onPreSendAbort = () => preSendController?.abort()
      options.preSendSignal.addEventListener('abort', onPreSendAbort, { once: true })
    }
    if (options.timeoutMs !== undefined) {
      preSendTimer = setTimeout(() => {
        preSendTimedOut = true
        preSendController?.abort()
      }, options.timeoutMs)
    }
  }
  const runBeforeSend = (): void => {
    if (preSendTimedOut) {
      throw new RuntimeRpcDeadlineError(method)
    }
    if (
      bridge?.signal.aborted ||
      options.preSendSignal?.aborted ||
      preSendController?.signal.aborted
    ) {
      throw createRuntimeRpcAbortError()
    }
    if (!isHostIdentityFenceCurrent(fence)) {
      throw new HostRouteUnverifiableError(method)
    }
    options.beforeWireSend?.()
  }
  try {
    const result = customCaller
      ? await (async () => {
          runBeforeSend()
          return withClientRpcDeadline(
            customCaller<TResult>(route, method, params, {
              ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
              ...(bridge ? { signal: bridge.signal } : {})
            }),
            options.timeoutMs,
            method
          )
        })()
      : route.target.kind === 'local' &&
          bridge &&
          typeof window !== 'undefined' &&
          typeof window.api?.runtime?.subscribe === 'function'
        ? await (async () => {
            runBeforeSend()
            return callAbortableLocalRuntime<TResult>(
              method,
              params,
              bridge.signal,
              options.timeoutMs
            )
          })()
        : await withClientRpcDeadline(
            callRuntimeRpc<TResult>(route.target, method, params, {
              ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
              ...(bridge
                ? { signal: bridge.signal }
                : preSendController
                  ? { admissionSignal: preSendController.signal }
                  : {}),
              expectedEnvironmentPairingRevision: fence.pairingRevision,
              beforeSend: runBeforeSend
            }),
            options.timeoutMs,
            method
          )
    if (!isHostIdentityFenceCurrent(fence)) {
      throw new HostRouteUnverifiableError(method)
    }
    return result
  } catch (err) {
    if (preSendTimedOut) {
      throw new RuntimeRpcDeadlineError(method)
    }
    throw err
  } finally {
    if (preSendTimer !== null) {
      clearTimeout(preSendTimer)
    }
    if (onPreSendAbort && options.preSendSignal) {
      options.preSendSignal.removeEventListener('abort', onPreSendAbort)
    }
    bridge?.dispose()
  }
}
