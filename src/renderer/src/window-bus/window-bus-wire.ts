import { parse as devalueParse, stringify as devalueStringify } from 'devalue'
import type {
  WindowBusEnvelope,
  WindowBusErrorCode,
  WindowBusTarget
} from '../../../shared/multi-window/window-bus-protocol'
import {
  isDetachedSurfaceKind,
  isOrcaWindowId,
  type DetachedSurfaceKind,
  type OrcaWindowId,
  type WindowRole,
  type WindowSlotKey
} from '../../../shared/multi-window/window-descriptor-types'

export const DEFAULT_WINDOW_BUS_RPC_TIMEOUT_MS = 5_000
export const MAIN_LOOPBACK_WINDOW_ID: OrcaWindowId = 'win_main'
export const MAIN_LOOPBACK_SLOT_KEY: WindowSlotKey = 'primary'
export const RPC_METHOD_PREFIX = 'rpc:'
export const EVENT_METHOD_PREFIX = 'evt:'

const VALID_ERROR_CODES: ReadonlySet<string> = new Set<WindowBusErrorCode>([
  'TARGET_WINDOW_CLOSED',
  'TARGET_FRAME_ROTATED',
  'SURFACE_NOT_DETACHED',
  'RPC_TIMEOUT',
  'INVALID_ENVELOPE',
  'HANDLER_ERROR',
  'AGENT_INPUT_BLOCKED',
  'AGENT_TARGET_NOT_FOUND'
])

export class WindowBusError extends Error {
  readonly code: WindowBusErrorCode
  constructor(code: WindowBusErrorCode, message: string) {
    super(message)
    this.name = 'WindowBusError'
    this.code = code
  }
}

export function isWindowBusError(value: unknown): value is WindowBusError {
  return value instanceof WindowBusError
}

export type WindowBusSenderMeta = {
  readonly senderWindowId: OrcaWindowId
  readonly senderSlotKey: WindowSlotKey
}
export type WindowBusRpcHandler = (...args: never[]) => unknown
export type WindowBusRpcHandlerMap = Record<string, WindowBusRpcHandler>
export type WindowBusEventListener<TPayload = unknown> = (
  payload: TPayload,
  meta: WindowBusSenderMeta
) => void
export type WindowBusTransport = {
  readonly windowId: OrcaWindowId
  readonly slotKey: WindowSlotKey
  busPost: (envelope: WindowBusEnvelope) => void
  onBusMessage: (listener: (envelope: WindowBusEnvelope) => void) => () => void
}
export type LoopbackPeerSpec = {
  windowId: OrcaWindowId
  role: WindowRole
  slotKey: WindowSlotKey
  surfaceKind?: DetachedSurfaceKind | null
  frameToken?: string
}
export type OutgoingRpcCall = {
  readonly target: WindowBusTarget
  readonly timeoutMs: number
  readonly namespace: string
  readonly method: string
  readonly args: unknown[]
}
export type OutgoingEventCall = {
  readonly target: WindowBusTarget
  readonly topic: string
  readonly payload: unknown
}
export type WindowBusWirePayload =
  | { kind: 'rpc-request'; callId: string; namespace: string; method: string; args: unknown[] }
  | { kind: 'rpc-response'; callId: string; ok: true; result: unknown }
  | {
      kind: 'rpc-response'
      callId: string
      ok: false
      errorCode: WindowBusErrorCode
      errorMessage: string
    }
  | { kind: 'event'; topic: string; payload: unknown }
export type OutboundBirpcMessage = {
  readonly target?: WindowBusTarget
  readonly serializedPayload: string
}
export type InboundBirpcMessage = {
  readonly decoded: WindowBusWirePayload
  readonly meta: WindowBusSenderMeta
}
export type RawBirpcMessage = {
  t?: string
  i?: string
  m?: string
  a?: unknown[]
  r?: unknown
  e?: unknown
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

export function isWindowBusErrorCode(value: unknown): value is WindowBusErrorCode {
  return typeof value === 'string' && VALID_ERROR_CODES.has(value)
}

export function readWindowBusErrorCode(error: unknown): WindowBusErrorCode {
  return isRecord(error) && isWindowBusErrorCode(error.code) ? error.code : 'HANDLER_ERROR'
}

export function readWindowBusErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message
  }
  return typeof error === 'string' && error.length > 0 ? error : 'Window bus handler failed'
}

export function parseWindowBusTarget(value: unknown): WindowBusTarget | null {
  if (!isRecord(value) || typeof value.kind !== 'string') {
    return null
  }
  switch (value.kind) {
    case 'main':
      return { kind: 'main' }
    case 'broadcast':
      if (value.excludeSelf !== undefined && typeof value.excludeSelf !== 'boolean') {
        return null
      }
      return value.excludeSelf === undefined
        ? { kind: 'broadcast' }
        : { kind: 'broadcast', excludeSelf: value.excludeSelf }
    case 'unicast':
      return isOrcaWindowId(value.windowId) ? { kind: 'unicast', windowId: value.windowId } : null
    case 'surface-owner':
      return isDetachedSurfaceKind(value.surfaceKind)
        ? { kind: 'surface-owner', surfaceKind: value.surfaceKind }
        : null
    default:
      return null
  }
}

function isWindowBusTarget(value: unknown): value is WindowBusTarget {
  return parseWindowBusTarget(value) !== null
}

export function isOutgoingRpcCall(value: unknown): value is OutgoingRpcCall {
  return (
    isRecord(value) &&
    isWindowBusTarget(value.target) &&
    typeof value.timeoutMs === 'number' &&
    typeof value.namespace === 'string' &&
    typeof value.method === 'string' &&
    Array.isArray(value.args)
  )
}

function isOutgoingEventCall(value: unknown): value is OutgoingEventCall {
  return isRecord(value) && isWindowBusTarget(value.target) && typeof value.topic === 'string'
}

function isWindowBusWirePayload(value: unknown): value is WindowBusWirePayload {
  if (!isRecord(value)) {
    return false
  }
  if (value.kind === 'event') {
    return typeof value.topic === 'string'
  }
  if (typeof value.callId !== 'string') {
    return false
  }
  if (value.kind === 'rpc-request') {
    return (
      typeof value.namespace === 'string' &&
      typeof value.method === 'string' &&
      Array.isArray(value.args)
    )
  }
  return (
    value.kind === 'rpc-response' &&
    (value.ok === true ||
      (value.ok === false &&
        isWindowBusErrorCode(value.errorCode) &&
        typeof value.errorMessage === 'string'))
  )
}

export function parseWindowBusWirePayload(serialized: string): WindowBusWirePayload | null {
  try {
    const raw: unknown = devalueParse(serialized)
    return isWindowBusWirePayload(raw) ? raw : null
  } catch {
    return null
  }
}

export function encodeWindowBusWirePayload(payload: WindowBusWirePayload): string {
  return devalueStringify(payload)
}

export function serializeBirpcMessage(msg: RawBirpcMessage): OutboundBirpcMessage {
  if (
    msg.t === 'q' &&
    msg.m === '__rpc' &&
    typeof msg.i === 'string' &&
    isOutgoingRpcCall(msg.a?.[0])
  ) {
    const { target, namespace, method, args } = msg.a[0]
    return {
      target,
      serializedPayload: encodeWindowBusWirePayload({
        kind: 'rpc-request',
        callId: msg.i,
        namespace,
        method,
        args
      })
    }
  }
  if (msg.t === 'q' && msg.m === '__event' && isOutgoingEventCall(msg.a?.[0])) {
    const { target, topic, payload } = msg.a[0]
    return {
      target,
      serializedPayload: encodeWindowBusWirePayload({ kind: 'event', topic, payload })
    }
  }
  const callId = typeof msg.i === 'string' ? msg.i : ''
  const wire: WindowBusWirePayload =
    msg.e !== undefined
      ? {
          kind: 'rpc-response',
          callId,
          ok: false,
          errorCode: readWindowBusErrorCode(msg.e),
          errorMessage: readWindowBusErrorMessage(msg.e)
        }
      : { kind: 'rpc-response', callId, ok: true, result: msg.r }
  return { serializedPayload: encodeWindowBusWirePayload(wire) }
}

export function deserializeBirpcMessage({ decoded, meta }: InboundBirpcMessage) {
  if (decoded.kind === 'rpc-request') {
    return {
      t: 'q',
      i: decoded.callId,
      m: `${RPC_METHOD_PREFIX}${decoded.namespace}\0${decoded.method}`,
      a: decoded.args
    }
  }
  if (decoded.kind === 'rpc-response') {
    return decoded.ok
      ? { t: 's', i: decoded.callId, r: decoded.result }
      : {
          t: 's',
          i: decoded.callId,
          e: new WindowBusError(decoded.errorCode, decoded.errorMessage)
        }
  }
  return { t: 'q', m: `${EVENT_METHOD_PREFIX}${decoded.topic}`, a: [decoded.payload, meta] }
}

export function invokeWindowBusRpcHandler(handler: WindowBusRpcHandler, args: unknown[]): unknown {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Wire arguments match the registered RPC handler contract.
  return handler(...(args as never[]))
}

export function registerWindowBusHandlersInMap(
  map: Map<string, WindowBusRpcHandler>,
  namespace: string,
  handlers: WindowBusRpcHandlerMap
): () => void {
  const entries = Object.entries(handlers).map(
    ([method, fn]) => [`${namespace}\0${method}`, fn] as const
  )
  for (const [key, fn] of entries) {
    map.set(key, fn)
  }
  return () => {
    for (const [key, fn] of entries) {
      if (map.get(key) === fn) {
        map.delete(key)
      }
    }
  }
}
