import type { Readable, Writable } from 'node:stream'
import type {
  JsonRpcId,
  JsonRpcMessage,
  JsonRpcNotificationMessage,
  JsonRpcRequestMessage,
  JsonRpcResponseMessage
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { ContentLengthStreamDecoder, encodeContentLengthFrame } from './content-length-stream-codec'
import {
  JsonRpcRemoteError,
  METHOD_NOT_FOUND_CODE,
  createAbortError,
  isNotificationMessage,
  isRequestMessage,
  toJsonRpcErrorObject,
  type ContentLengthJsonRpcChannelOptions,
  type ContentLengthJsonRpcRequestOptions,
  type JsonRpcCloseListener,
  type JsonRpcNotificationListener,
  type JsonRpcRequestHandler
} from './jsonrpc-channel-protocol'

export {
  JsonRpcRemoteError,
  type ContentLengthJsonRpcChannelOptions,
  type ContentLengthJsonRpcRequestOptions,
  type JsonRpcCloseListener,
  type JsonRpcNotificationListener,
  type JsonRpcRequestHandler
}

type PendingRequest = {
  resolve: (result: unknown) => void
  reject: (error: Error) => void
  cleanup: () => void
}

export class ContentLengthJsonRpcChannel {
  private readonly readable: Readable
  private readonly writable: Writable
  private readonly onProtocolError?: (error: Error) => void
  private readonly decoder: ContentLengthStreamDecoder

  private nextRequestId = 1
  private readonly pendingRequests = new Map<JsonRpcId, PendingRequest>()
  private readonly notificationListeners = new Set<JsonRpcNotificationListener>()
  private readonly closeListeners = new Set<JsonRpcCloseListener>()
  private requestHandler: JsonRpcRequestHandler | null = null
  private disposed = false
  private disposeReason: Error | undefined

  private readonly onReadableData = (chunk: Buffer | Uint8Array | string): void => {
    const bufferChunk = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    this.decoder.push(bufferChunk)
  }

  private readonly onReadableEnd = (): void => {
    this.dispose()
  }

  private readonly onStreamError = (error: Error): void => {
    this.dispose(error)
  }

  constructor(options: ContentLengthJsonRpcChannelOptions) {
    this.readable = options.readable
    this.writable = options.writable
    this.onProtocolError = options.onProtocolError

    this.decoder = new ContentLengthStreamDecoder({
      maxFrameBytes: options.maxFrameBytes,
      onMessage: (message) => this.handleIncomingMessage(message),
      onError: (error) => {
        this.onProtocolError?.(error)
        if (this.decoder.isStopped) {
          this.dispose(error)
        }
      }
    })

    this.readable.on('data', this.onReadableData)
    this.readable.on('end', this.onReadableEnd)
    this.readable.on('close', this.onReadableEnd)
    this.readable.on('error', this.onStreamError)
    this.writable.on('error', this.onStreamError)
  }

  sendRequest<TResult = unknown>(
    method: string,
    params?: unknown,
    options?: ContentLengthJsonRpcRequestOptions
  ): Promise<TResult> {
    if (this.disposed) {
      return Promise.reject(this.disposeReason ?? new Error('JSON-RPC channel is disposed'))
    }
    if (options?.signal?.aborted) {
      return Promise.reject(createAbortError(options.signal.reason))
    }
    if (!this.isStreamWritable()) {
      return Promise.reject(new Error('JSON-RPC writable stream is closed'))
    }
    if (
      options?.timeoutMs !== undefined &&
      (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 0)
    ) {
      return Promise.reject(new RangeError(`Invalid timeoutMs: ${String(options.timeoutMs)}`))
    }

    const id = this.nextRequestId++
    const message: JsonRpcRequestMessage =
      params === undefined ? { jsonrpc: '2.0', id, method } : { jsonrpc: '2.0', id, method, params }

    return new Promise<TResult>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const signal = options?.signal

      const onAbort = (): void => {
        this.cancelPendingRequest(id, createAbortError(signal?.reason))
      }

      const cleanup = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer)
          timer = undefined
        }
        signal?.removeEventListener('abort', onAbort)
      }

      if (options?.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          this.cancelPendingRequest(
            id,
            new Error(`JSON-RPC request "${method}" timed out after ${options.timeoutMs}ms`)
          )
        }, options.timeoutMs)
      }

      signal?.addEventListener('abort', onAbort, { once: true })

      this.pendingRequests.set(id, {
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: JSON-RPC response payload is untyped wire JSON resolved to caller generic TResult
        resolve: resolve as (result: unknown) => void,
        reject,
        cleanup
      })

      try {
        this.writable.write(encodeContentLengthFrame(message))
      } catch (error) {
        this.takePendingRequest(id)?.cleanup()
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  sendNotification(method: string, params?: unknown): void {
    const message: JsonRpcNotificationMessage =
      params === undefined ? { jsonrpc: '2.0', method } : { jsonrpc: '2.0', method, params }
    this.writeIfOpen(message)
  }

  onNotification(listener: JsonRpcNotificationListener): () => void {
    if (this.disposed) {
      return () => {}
    }
    this.notificationListeners.add(listener)
    return () => {
      this.notificationListeners.delete(listener)
    }
  }

  onRequest(handler: JsonRpcRequestHandler): () => void {
    if (this.disposed) {
      return () => {}
    }
    this.requestHandler = handler
    return () => {
      if (this.requestHandler === handler) {
        this.requestHandler = null
      }
    }
  }

  onClose(listener: JsonRpcCloseListener): () => void {
    if (this.disposed) {
      return () => {}
    }
    this.closeListeners.add(listener)
    return () => {
      this.closeListeners.delete(listener)
    }
  }

  dispose(reason?: Error): void {
    if (this.disposed) {
      return
    }
    this.disposed = true
    this.disposeReason = reason

    this.readable.off('data', this.onReadableData)
    this.readable.off('end', this.onReadableEnd)
    this.readable.off('close', this.onReadableEnd)
    this.readable.off('error', this.onStreamError)
    this.writable.off('error', this.onStreamError)

    this.decoder.reset()

    const pendingEntries = [...this.pendingRequests.values()]
    this.pendingRequests.clear()
    const rejectionError = reason ?? new Error('JSON-RPC channel disposed')
    for (const entry of pendingEntries) {
      entry.cleanup()
      entry.reject(rejectionError)
    }

    const listeners = [...this.closeListeners]
    this.closeListeners.clear()
    this.notificationListeners.clear()
    this.requestHandler = null

    for (const listener of listeners) {
      listener(reason)
    }
  }

  private handleIncomingMessage(message: JsonRpcMessage): void {
    if (this.disposed) {
      return
    }
    if (isRequestMessage(message)) {
      void this.handleIncomingRequest(message)
      return
    }
    if (isNotificationMessage(message)) {
      for (const listener of this.notificationListeners) {
        listener(message.method, message.params)
      }
      return
    }
    if ('id' in message) {
      this.handleIncomingResponse(message)
    }
  }

  private handleIncomingResponse(response: JsonRpcResponseMessage): void {
    if (response.id === null || response.id === undefined) {
      return
    }
    const pending = this.takePendingRequest(response.id)
    if (!pending) {
      return
    }
    pending.cleanup()

    if ('error' in response && response.error !== undefined) {
      pending.reject(new JsonRpcRemoteError(response.error))
      return
    }
    pending.resolve(response.result)
  }

  private async handleIncomingRequest(request: JsonRpcRequestMessage): Promise<void> {
    const handler = this.requestHandler
    if (!handler) {
      this.writeIfOpen({
        jsonrpc: '2.0',
        id: request.id,
        error: { code: METHOD_NOT_FOUND_CODE, message: `Method not found: ${request.method}` }
      })
      return
    }

    try {
      const result = await handler(request.method, request.params, request.id)
      // JSON-RPC 2.0 requires `result` to remain present even when a handler returns void/undefined.
      this.writeIfOpen({
        jsonrpc: '2.0',
        id: request.id,
        result: result === undefined ? null : result
      })
    } catch (error) {
      this.writeIfOpen({ jsonrpc: '2.0', id: request.id, error: toJsonRpcErrorObject(error) })
    }
  }

  private cancelPendingRequest(id: JsonRpcId, error: Error): void {
    const pending = this.takePendingRequest(id)
    if (!pending) {
      return
    }
    pending.cleanup()
    this.writeIfOpen({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id } })
    pending.reject(error)
  }

  private takePendingRequest(id: JsonRpcId): PendingRequest | undefined {
    const pending = this.pendingRequests.get(id)
    if (pending) {
      this.pendingRequests.delete(id)
    }
    return pending
  }

  private isStreamWritable(): boolean {
    return !this.writable.destroyed && !this.writable.writableEnded
  }

  private writeIfOpen(message: JsonRpcMessage): void {
    if (this.disposed || !this.isStreamWritable()) {
      return
    }
    this.writable.write(encodeContentLengthFrame(message))
  }
}
