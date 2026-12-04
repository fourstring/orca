import type { Readable, Writable } from 'node:stream'
import type {
  JsonRpcErrorObject,
  JsonRpcId,
  JsonRpcMessage,
  JsonRpcNotificationMessage,
  JsonRpcRequestMessage
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'

export const METHOD_NOT_FOUND_CODE = -32601
export const INTERNAL_ERROR_CODE = -32603

export class JsonRpcRemoteError extends Error {
  readonly code: number
  readonly data?: unknown

  constructor(error: JsonRpcErrorObject) {
    super(error.message)
    this.name = 'JsonRpcRemoteError'
    this.code = error.code
    if ('data' in error) {
      this.data = error.data
    }
  }
}

export type ContentLengthJsonRpcRequestOptions = {
  signal?: AbortSignal
  timeoutMs?: number
}

export type JsonRpcNotificationListener = (method: string, params: unknown) => void

export type JsonRpcRequestHandler = (
  method: string,
  params: unknown,
  id: JsonRpcId
) => Promise<unknown> | unknown

export type JsonRpcCloseListener = (error?: Error) => void

export type ContentLengthJsonRpcChannelOptions = {
  readable: Readable
  writable: Writable
  maxFrameBytes?: number
  onProtocolError?: (error: Error) => void
}

export function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === 'AbortError') {
    return reason
  }
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === 'string'
        ? reason
        : 'Request aborted'
  const error = new Error(message, reason !== undefined ? { cause: reason } : undefined)
  error.name = 'AbortError'
  return error
}

export function toJsonRpcErrorObject(error: unknown): JsonRpcErrorObject {
  if (error instanceof JsonRpcRemoteError) {
    return {
      code: error.code,
      message: error.message,
      ...(error.data !== undefined ? { data: error.data } : {})
    }
  }
  return {
    code: INTERNAL_ERROR_CODE,
    message: error instanceof Error ? error.message : String(error)
  }
}

export function isRequestMessage(message: JsonRpcMessage): message is JsonRpcRequestMessage {
  return (
    'method' in message &&
    typeof message.method === 'string' &&
    'id' in message &&
    message.id !== undefined &&
    message.id !== null
  )
}

export function isNotificationMessage(
  message: JsonRpcMessage
): message is JsonRpcNotificationMessage {
  return (
    'method' in message &&
    typeof message.method === 'string' &&
    (!('id' in message) || message.id === undefined)
  )
}
