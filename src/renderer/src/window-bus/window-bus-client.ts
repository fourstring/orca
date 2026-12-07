import { createBirpc } from 'birpc'
import { createNonSecureContextUuid } from '../../../shared/identifiers/non-secure-context-uuid'
import type { WindowBusTarget } from '../../../shared/multi-window/window-bus-protocol'
import { createLoopbackClusterWithFactory } from './window-bus-loopback'
import {
  DEFAULT_WINDOW_BUS_RPC_TIMEOUT_MS,
  EVENT_METHOD_PREFIX,
  RPC_METHOD_PREFIX,
  WindowBusError,
  deserializeBirpcMessage,
  invokeWindowBusRpcHandler,
  isOutgoingRpcCall,
  parseWindowBusWirePayload,
  registerWindowBusHandlersInMap,
  serializeBirpcMessage,
  type LoopbackPeerSpec,
  type OutboundBirpcMessage,
  type OutgoingEventCall,
  type OutgoingRpcCall,
  type WindowBusEventListener,
  type WindowBusRpcHandler,
  type WindowBusRpcHandlerMap,
  type WindowBusSenderMeta,
  type WindowBusTransport
} from './window-bus-wire'

export {
  DEFAULT_WINDOW_BUS_RPC_TIMEOUT_MS,
  WindowBusError,
  isWindowBusError
} from './window-bus-wire'
export type {
  LoopbackPeerSpec,
  WindowBusEventListener,
  WindowBusRpcHandler,
  WindowBusRpcHandlerMap,
  WindowBusSenderMeta,
  WindowBusTransport
} from './window-bus-wire'

export function createWindowBusClient(transport: WindowBusTransport) {
  const rpcHandlers = new Map<string, WindowBusRpcHandler>()
  const eventListeners = new Map<string, Set<WindowBusEventListener>>()
  let unsubscribeTransport: (() => void) | null = null

  const rpc = createBirpc<
    {
      __rpc: (call: OutgoingRpcCall) => unknown
      __event: (event: OutgoingEventCall) => void
    },
    Record<string, never>,
    false
  >(
    {},
    {
      proxify: false,
      timeout: -1,
      post: (outbound: OutboundBirpcMessage, replyTarget?: WindowBusTarget) => {
        const target = outbound.target ?? replyTarget
        if (target) {
          transport.busPost({
            messageId: createNonSecureContextUuid(),
            senderWindowId: transport.windowId,
            senderSlotKey: transport.slotKey,
            target,
            serializedPayload: outbound.serializedPayload
          })
        }
      },
      on: (fn) => {
        unsubscribeTransport = transport.onBusMessage((envelope) => {
          const decoded = parseWindowBusWirePayload(envelope.serializedPayload)
          if (decoded) {
            fn(
              {
                decoded,
                meta: {
                  senderWindowId: envelope.senderWindowId,
                  senderSlotKey: envelope.senderSlotKey
                }
              },
              { kind: 'unicast', windowId: envelope.senderWindowId }
            )
          }
        })
      },
      off: () => {
        unsubscribeTransport?.()
        unsubscribeTransport = null
      },
      serialize: serializeBirpcMessage,
      deserialize: deserializeBirpcMessage,
      onRequest: (req, next) => {
        const arg = req.a[0]
        const timeoutMs =
          isOutgoingRpcCall(arg) && arg.timeoutMs > 0
            ? arg.timeoutMs
            : DEFAULT_WINDOW_BUS_RPC_TIMEOUT_MS
        return new Promise((resolve, reject) => {
          const timer = globalThis.setTimeout(
            () =>
              reject(
                new WindowBusError('RPC_TIMEOUT', `Window bus RPC timed out after ${timeoutMs}ms`)
              ),
            timeoutMs
          )
          void next(req).then(
            (value) => {
              globalThis.clearTimeout(timer)
              resolve(value)
            },
            (error) => {
              globalThis.clearTimeout(timer)
              reject(error)
            }
          )
        })
      },
      resolver: (name) => {
        if (name.startsWith(EVENT_METHOD_PREFIX)) {
          const topic = name.slice(EVENT_METHOD_PREFIX.length)
          return (payload: unknown, meta: WindowBusSenderMeta) => {
            for (const listener of Array.from(eventListeners.get(topic) ?? [])) {
              try {
                listener(payload, meta)
              } catch {
                // Isolate subscriber exceptions so sibling listeners still receive updates.
              }
            }
          }
        }
        if (name.startsWith(RPC_METHOD_PREFIX)) {
          const key = name.slice(RPC_METHOD_PREFIX.length)
          const handler = rpcHandlers.get(key)
          return handler
            ? (...args: unknown[]) => invokeWindowBusRpcHandler(handler, args)
            : () => {
                throw new WindowBusError(
                  'HANDLER_ERROR',
                  `No window bus handler for ${key.replace('\0', '.')}`
                )
              }
        }
        return undefined
      }
    }
  )

  return {
    windowId: transport.windowId,
    slotKey: transport.slotKey,
    callWindowRpc: async <TResponse = unknown>(
      target: WindowBusTarget,
      namespace: string,
      method: string,
      args: unknown[] = [],
      options?: { timeoutMs?: number }
    ): Promise<TResponse> => {
      const result = await rpc.$call('__rpc', {
        target,
        timeoutMs: options?.timeoutMs ?? DEFAULT_WINDOW_BUS_RPC_TIMEOUT_MS,
        namespace,
        method,
        args
      })
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Caller supplies TResponse matching the negotiated RPC method contract.
      return result as TResponse
    },
    emitWindowEvent: (target: WindowBusTarget, topic: string, payload: unknown): void => {
      void rpc.$callEvent('__event', { target, topic, payload })
    },
    subscribeWindowEvent: <TPayload = unknown>(
      topic: string,
      listener: WindowBusEventListener<TPayload>
    ): (() => void) => {
      const wrapped: WindowBusEventListener = (payload, meta) => {
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Caller supplies TPayload matching the subscribed event topic contract.
        listener(payload as TPayload, meta)
      }
      const set = eventListeners.get(topic) ?? new Set<WindowBusEventListener>()
      eventListeners.set(topic, set)
      set.add(wrapped)
      return () => {
        set.delete(wrapped)
        if (set.size === 0) {
          eventListeners.delete(topic)
        }
      }
    },
    registerWindowRpcHandlers: (
      namespace: string,
      handlers: WindowBusRpcHandlerMap
    ): (() => void) => registerWindowBusHandlersInMap(rpcHandlers, namespace, handlers),
    dispose: (): void => {
      rpc.$close()
      rpcHandlers.clear()
      eventListeners.clear()
    }
  }
}

export type WindowBusClient = ReturnType<typeof createWindowBusClient>

export function createLoopbackWindowBusCluster() {
  return createLoopbackClusterWithFactory(createWindowBusClient)
}

export type LoopbackWindowBusCluster = ReturnType<typeof createLoopbackWindowBusCluster>

let desktopClient: WindowBusClient | null = null
let testOverrideClient: WindowBusClient | null = null

export function getDefaultWindowBusClient(): WindowBusClient {
  if (testOverrideClient) {
    return testOverrideClient
  }
  if (!desktopClient) {
    const api = typeof window !== 'undefined' ? window.api?.windows : undefined
    desktopClient = api
      ? createWindowBusClient({
          windowId: api.bootstrap.windowId,
          slotKey: api.bootstrap.slotKey,
          busPost: (envelope) => api.busPost(envelope),
          onBusMessage: (listener) => api.onBusMessage(listener)
        })
      : createLoopbackWindowBusCluster().addPeer({
          windowId: 'win_primary',
          role: 'primary',
          slotKey: 'primary',
          surfaceKind: null
        })
  }
  return desktopClient
}

export function installLoopbackWindowBusForTests(options?: {
  primaryPeer?: Partial<LoopbackPeerSpec>
}) {
  const cluster = createLoopbackWindowBusCluster()
  const primaryClient = cluster.addPeer({
    windowId: options?.primaryPeer?.windowId ?? 'win_primary',
    role: options?.primaryPeer?.role ?? 'primary',
    slotKey: options?.primaryPeer?.slotKey ?? 'primary',
    surfaceKind: options?.primaryPeer?.surfaceKind ?? null,
    frameToken: options?.primaryPeer?.frameToken
  })
  const previous = testOverrideClient
  testOverrideClient = primaryClient
  return {
    cluster,
    primaryClient,
    restore: (): void => {
      if (testOverrideClient === primaryClient) {
        testOverrideClient = previous
      }
      cluster.dispose()
    }
  }
}

export const callWindowRpc = <TResponse = unknown>(
  target: WindowBusTarget,
  namespace: string,
  method: string,
  args: unknown[] = [],
  options?: { timeoutMs?: number }
): Promise<TResponse> =>
  getDefaultWindowBusClient().callWindowRpc<TResponse>(target, namespace, method, args, options)

export const emitWindowEvent = (target: WindowBusTarget, topic: string, payload: unknown): void =>
  getDefaultWindowBusClient().emitWindowEvent(target, topic, payload)

export const subscribeWindowEvent = <TPayload = unknown>(
  topic: string,
  listener: WindowBusEventListener<TPayload>
): (() => void) => getDefaultWindowBusClient().subscribeWindowEvent(topic, listener)

export const registerWindowRpcHandlers = (
  namespace: string,
  handlers: WindowBusRpcHandlerMap
): (() => void) => getDefaultWindowBusClient().registerWindowRpcHandlers(namespace, handlers)
