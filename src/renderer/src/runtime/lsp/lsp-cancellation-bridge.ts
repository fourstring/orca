import { getHostOperationOwnership } from '../../../../shared/execution-host/host-operation-ownership'
import type { RuntimeRpcResponse } from '../../../../shared/remote-runtime/rpc/runtime-rpc-envelope'
import {
  createRuntimeRpcAbortError,
  RuntimeRpcDeadlineError
} from '../rpc/calls/abortable-runtime-environment-call'
import { callHostRoute, HostRouteUnverifiableError } from '../rpc/calls/host-route-call'
import { RuntimeRpcCallError } from '../rpc/calls/runtime-rpc-result'
import {
  captureHostIdentityFence,
  isHostIdentityFenceCurrent
} from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'

/** Monaco-compatible cancellation token contract without importing monaco-editor into runtime. */
export type LspCancellationToken = {
  readonly isCancellationRequested: boolean
  onCancellationRequested(listener: () => void): { dispose(): void }
}

export type LspRequestCallOptions = {
  token?: LspCancellationToken
  signal?: AbortSignal
  timeoutMs?: number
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
  const fence = captureHostIdentityFence(route)
  try {
    const result = customCaller
      ? await customCaller<TResult>(route, method, params, {
          ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
          ...(bridge ? { signal: bridge.signal } : {})
        })
      : route.target.kind === 'local' &&
          bridge &&
          typeof window !== 'undefined' &&
          typeof window.api?.runtime?.subscribe === 'function'
        ? await callAbortableLocalRuntime<TResult>(method, params, bridge.signal, options.timeoutMs)
        : await callHostRoute<TResult>(route, method, params, {
            ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
            ...(bridge ? { signal: bridge.signal } : {})
          })
    if (!isHostIdentityFenceCurrent(fence)) {
      throw new HostRouteUnverifiableError(method)
    }
    return result
  } finally {
    bridge?.dispose()
  }
}
