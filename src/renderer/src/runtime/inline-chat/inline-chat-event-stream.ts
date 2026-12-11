import type { InlineChatSubscriptionEvent } from '../../../../shared/inline-chat/inline-chat-types'
import type { RuntimeClientTarget } from '../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { hasRuntimeRpcErrorCode } from '../../../../shared/remote-runtime/rpc/runtime-rpc-error-code'
import { createRuntimeRpcAbortError } from '../rpc/calls/abortable-runtime-environment-call'
import { callRuntimeRpc } from '../rpc/calls/runtime-rpc-call'
import { subscribeRuntimeRpc } from '../rpc/subscriptions/runtime-rpc-subscribe'
import { parseInlineChatStreamFrame } from './inline-chat-stream-frame-parser'

const RECONNECT_BASE_DELAY_MS = 250
const RECONNECT_MAX_DELAY_MS = 5_000
const UNSUBSCRIBE_TIMEOUT_MS = 5_000

export type InlineChatSubscriptionHandlers = {
  onEvent: (event: InlineChatSubscriptionEvent) => void
  onReady?: (subscriptionId: string, meta: { reconnected: boolean }) => void
  onResync?: () => void
  onError?: (error: unknown) => void
  onClose?: () => void
}

export type InlineChatSubscribeOptions = {
  signal?: AbortSignal
  /** Automatically reconnect on transient stream drop and trigger `onResync` on new `ready`. Defaults to `true`. */
  reconnect?: boolean
  /** Keep the handle open and retry in the background if the initial connect fails transiently. Defaults to `false`. */
  retryInitialConnect?: boolean
}

export type InlineChatSubscriptionHandle = {
  unsubscribe: () => void
}

export function isInlineChatMethodUnavailableError(error: unknown): boolean {
  return (
    hasRuntimeRpcErrorCode(error, 'method_not_found') || hasRuntimeRpcErrorCode(error, 'forbidden')
  )
}

function sendBestEffortUnsubscribe(target: RuntimeClientTarget, subscriptionId: string): void {
  void callRuntimeRpc<{ unsubscribed: boolean }>(
    target,
    'inlineChat.unsubscribe',
    { subscriptionId },
    { timeoutMs: UNSUBSCRIBE_TIMEOUT_MS, background: true, skipCompatibilityCheck: true }
  ).catch(() => undefined)
}

export async function openInlineChatEventStream(
  target: RuntimeClientTarget,
  params: { repoCommonDirKeys?: string[] },
  handlers: InlineChatSubscriptionHandlers,
  options: InlineChatSubscribeOptions = {}
): Promise<InlineChatSubscriptionHandle> {
  const signal = options.signal
  if (signal?.aborted) {
    throw createRuntimeRpcAbortError()
  }
  const reconnectEnabled = options.reconnect !== false
  let closed = false
  let generation = 0
  let hasConnectedOnce = false
  let hadConnectFailure = false
  let reconnectAttempt = 0
  let activeSubscriptionId: string | null = null
  let transportHandle: { unsubscribe: () => void } | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null

  const clearReconnectTimer = (): void => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
  }

  const releaseTransport = (notifyServer: boolean): void => {
    const subscriptionId = activeSubscriptionId
    activeSubscriptionId = null
    const handle = transportHandle
    transportHandle = null
    if (notifyServer && subscriptionId !== null) {
      sendBestEffortUnsubscribe(target, subscriptionId)
    }
    handle?.unsubscribe()
  }

  const teardown = (): void => {
    if (closed) {
      return
    }
    closed = true
    generation += 1
    clearReconnectTimer()
    signal?.removeEventListener('abort', teardown)
    releaseTransport(true)
    handlers.onClose?.()
  }

  const scheduleReconnect = (candidate: number): void => {
    if (closed || !reconnectEnabled || candidate !== generation || reconnectTimer !== null) {
      return
    }
    const delay = Math.min(RECONNECT_BASE_DELAY_MS * 2 ** reconnectAttempt, RECONNECT_MAX_DELAY_MS)
    reconnectAttempt += 1
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      if (!closed && candidate === generation) {
        void connect(false)
      }
    }, delay)
  }

  const handleDrop = (candidate: number, error?: unknown): void => {
    if (closed || candidate !== generation) {
      return
    }
    hadConnectFailure = true
    if (error !== undefined) {
      handlers.onError?.(error)
      if (closed || candidate !== generation) {
        return
      }
    }
    if (error !== undefined && isInlineChatMethodUnavailableError(error)) {
      teardown()
      return
    }
    generation += 1
    releaseTransport(false)
    if (!reconnectEnabled) {
      closed = true
      signal?.removeEventListener('abort', teardown)
      handlers.onClose?.()
      return
    }
    scheduleReconnect(generation)
  }

  const connect = async (isInitial: boolean): Promise<void> => {
    const candidate = ++generation
    let ownReadyId: string | null = null
    releaseTransport(false)
    try {
      const opened = await subscribeRuntimeRpc(target, 'inlineChat.subscribe', params, {
        onEvent: (raw) => {
          const frame = parseInlineChatStreamFrame(raw)
          if (!frame) {
            return
          }
          if (closed || candidate !== generation) {
            if (frame.type === 'ready') {
              sendBestEffortUnsubscribe(target, frame.subscriptionId)
            }
            return
          }
          if (frame.type === 'ready') {
            const reconnected = hasConnectedOnce || hadConnectFailure
            hasConnectedOnce = true
            hadConnectFailure = false
            reconnectAttempt = 0
            ownReadyId = frame.subscriptionId
            activeSubscriptionId = frame.subscriptionId
            handlers.onReady?.(frame.subscriptionId, { reconnected })
            if (reconnected) {
              handlers.onResync?.()
            }
            return
          }
          if (frame.type === 'end') {
            ownReadyId = null
            activeSubscriptionId = null
            handleDrop(candidate)
            return
          }
          handlers.onEvent(frame)
        },
        onError: (error) => {
          if (closed || candidate !== generation) {
            return
          }
          handleDrop(candidate, error)
        },
        onClose: () => {
          if (closed || candidate !== generation) {
            return
          }
          ownReadyId = null
          activeSubscriptionId = null
          handleDrop(candidate)
        }
      })
      if (closed || candidate !== generation) {
        opened.unsubscribe()
        if (ownReadyId !== null && ownReadyId !== activeSubscriptionId) {
          sendBestEffortUnsubscribe(target, ownReadyId)
        }
        ownReadyId = null
        return
      }
      transportHandle = opened
    } catch (error) {
      if (closed || candidate !== generation) {
        return
      }
      if (
        isInitial &&
        (!options.retryInitialConnect || isInlineChatMethodUnavailableError(error))
      ) {
        closed = true
        signal?.removeEventListener('abort', teardown)
        throw error
      }
      handleDrop(candidate, error)
    }
  }

  signal?.addEventListener('abort', teardown, { once: true })
  await connect(true)
  return { unsubscribe: teardown }
}
