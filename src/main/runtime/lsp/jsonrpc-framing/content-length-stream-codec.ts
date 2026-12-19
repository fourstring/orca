import type { JsonRpcMessage } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'

export {
  ContentLengthJsonRpcChannel,
  JsonRpcRemoteError,
  type ContentLengthJsonRpcChannelOptions,
  type ContentLengthJsonRpcRequestOptions,
  type JsonRpcCloseListener,
  type JsonRpcNotificationListener,
  type JsonRpcRequestHandler
} from './content-length-jsonrpc-channel'

export const DEFAULT_MAX_FRAME_BYTES = 64 * 1024 * 1024
const DEFAULT_MAX_HEADER_BYTES = 64 * 1024
const HEADER_TERMINATOR = Buffer.from('\r\n\r\n', 'ascii')

export type ContentLengthStreamDecoderOptions = {
  maxFrameBytes?: number
  onMessage: (message: JsonRpcMessage) => void
  onError?: (error: Error) => void
}

export function encodeContentLengthFrame(message: JsonRpcMessage): Buffer {
  const payload = Buffer.from(JSON.stringify(message), 'utf8')
  const header = Buffer.from(`Content-Length: ${payload.length}\r\n\r\n`, 'ascii')
  return Buffer.concat([header, payload])
}

function isJsonRpcMessageObject(value: unknown): value is JsonRpcMessage {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'jsonrpc' in value &&
    value.jsonrpc === '2.0'
  )
}

/**
 * Stateful `Content-Length` JSON-RPC 2.0 frame decoder.
 * Accumulates raw UTF-8 byte slices before decoding so multi-byte codepoints split across chunks stay intact.
 */
export class ContentLengthStreamDecoder {
  private readonly maxFrameBytes: number
  private readonly maxHeaderBytes: number
  private readonly onMessage: (message: JsonRpcMessage) => void
  private readonly onError?: (error: Error) => void

  private buffer: Buffer = Buffer.alloc(0)
  private expectedContentLength: number | null = null
  private stopped = false

  constructor(options: ContentLengthStreamDecoderOptions) {
    const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES
    if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes <= 0) {
      throw new RangeError(`Invalid maxFrameBytes: ${String(maxFrameBytes)}`)
    }
    this.maxFrameBytes = maxFrameBytes
    this.maxHeaderBytes = Math.min(maxFrameBytes, DEFAULT_MAX_HEADER_BYTES)
    this.onMessage = options.onMessage
    this.onError = options.onError
  }

  get isStopped(): boolean {
    return this.stopped
  }

  reset(): void {
    this.buffer = Buffer.alloc(0)
    this.expectedContentLength = null
    this.stopped = false
  }

  push(chunk: Buffer | Uint8Array): void {
    if (this.stopped || chunk.byteLength === 0) {
      return
    }

    const incoming = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)

    this.buffer = this.buffer.length === 0 ? incoming : Buffer.concat([this.buffer, incoming])

    try {
      while (!this.stopped) {
        if (this.expectedContentLength === null) {
          const headerEnd = this.buffer.indexOf(HEADER_TERMINATOR)
          if (headerEnd === -1) {
            if (this.buffer.length > this.maxHeaderBytes) {
              this.failFraming(new Error(`LSP header block exceeded ${this.maxHeaderBytes} bytes`))
            }
            break
          }
          if (headerEnd > this.maxHeaderBytes) {
            this.failFraming(new Error(`LSP header block exceeded ${this.maxHeaderBytes} bytes`))
            break
          }

          const headerBlock = this.buffer.subarray(0, headerEnd).toString('ascii')
          const contentLength = this.parseContentLength(headerBlock)
          if (contentLength === null) {
            break
          }

          this.buffer = this.buffer.subarray(headerEnd + HEADER_TERMINATOR.length)
          this.expectedContentLength = contentLength
        }

        if (this.buffer.length < this.expectedContentLength) {
          break
        }

        const bodyBuffer = this.buffer.subarray(0, this.expectedContentLength)
        this.buffer =
          this.buffer.length === this.expectedContentLength
            ? Buffer.alloc(0)
            : this.buffer.subarray(this.expectedContentLength)
        this.expectedContentLength = null

        const message = this.decodeMessage(bodyBuffer)
        if (message !== null) {
          this.onMessage(message)
        }
      }
    } finally {
      // Copy any retained unconsumed slice so caller mutation of `chunk` cannot corrupt buffered frames.
      if (this.buffer.length > 0 && this.buffer.buffer === incoming.buffer) {
        this.buffer = Buffer.from(this.buffer)
      }
    }
  }

  private parseContentLength(headerBlock: string): number | null {
    let contentLength: number | null = null
    for (const line of headerBlock.split('\r\n')) {
      if (line.length === 0) {
        continue
      }
      const colonIndex = line.indexOf(':')
      if (colonIndex <= 0) {
        this.failFraming(new Error(`Malformed LSP header line: ${line}`))
        return null
      }
      const name = line.slice(0, colonIndex).trim().toLowerCase()
      const value = line.slice(colonIndex + 1).trim()
      if (name === 'content-length') {
        if (!/^\d+$/.test(value)) {
          this.failFraming(new Error(`Invalid Content-Length header value: ${value}`))
          return null
        }
        const parsed = Number(value)
        if (!Number.isSafeInteger(parsed)) {
          this.failFraming(new Error(`Content-Length out of safe integer range: ${value}`))
          return null
        }
        if (parsed > this.maxFrameBytes) {
          this.failFraming(
            new Error(`Content-Length ${parsed} exceeds maxFrameBytes (${this.maxFrameBytes})`)
          )
          return null
        }
        if (contentLength !== null && contentLength !== parsed) {
          this.failFraming(new Error('Conflicting Content-Length headers'))
          return null
        }
        contentLength = parsed
      }
    }

    if (contentLength === null) {
      this.failFraming(new Error('Missing Content-Length header'))
      return null
    }
    return contentLength
  }

  private decodeMessage(bodyBuffer: Buffer): JsonRpcMessage | null {
    let parsed: unknown
    try {
      parsed = JSON.parse(bodyBuffer.toString('utf8'))
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error))
      this.onError?.(new Error(`Failed to parse JSON-RPC payload: ${err.message}`, { cause: err }))
      return null
    }

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      this.onError?.(new Error('Invalid JSON-RPC payload: expected JSON object'))
      return null
    }
    if (!isJsonRpcMessageObject(parsed)) {
      const version = 'jsonrpc' in parsed ? parsed.jsonrpc : undefined
      this.onError?.(new Error(`Invalid JSON-RPC version: ${String(version)}`))
      return null
    }
    return parsed
  }

  private failFraming(error: Error): void {
    this.stopped = true
    this.buffer = Buffer.alloc(0)
    this.expectedContentLength = null
    this.onError?.(error)
  }
}
