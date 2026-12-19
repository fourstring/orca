import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { JsonRpcMessage } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  ContentLengthJsonRpcChannel,
  ContentLengthStreamDecoder,
  JsonRpcRemoteError,
  encodeContentLengthFrame
} from './content-length-stream-codec'

function captureEncodedFrames(stream: PassThrough): JsonRpcMessage[] {
  const received: JsonRpcMessage[] = []
  const decoder = new ContentLengthStreamDecoder({
    onMessage: (message) => received.push(message)
  })
  stream.on('data', (chunk: Buffer) => decoder.push(chunk))
  return received
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve)
  })
}

describe('ContentLengthStreamDecoder', () => {
  it('round-trips multi-byte UTF-8 payloads split 1-3 bytes at a time and concatenated sticky frames', () => {
    const messages: JsonRpcMessage[] = [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'textDocument/hover',
        params: { text: '你好世界，中文测试 🚀🧪👨‍👩‍👧‍👦 café' }
      },
      {
        jsonrpc: '2.0',
        method: 'window/logMessage',
        params: { message: '第二帧 🎯 終わり' }
      }
    ]

    const frame1 = encodeContentLengthFrame(messages[0])
    const frame2Body = Buffer.from(JSON.stringify(messages[1]), 'utf8')
    const frame2 = Buffer.concat([
      Buffer.from(
        `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\ncontent-length: ${frame2Body.length}\r\n\r\n`,
        'ascii'
      ),
      frame2Body
    ])

    // First pass: split concatenated frames 1-3 bytes at a time across header and multi-byte UTF-8 body boundaries.
    const decodedSplit: JsonRpcMessage[] = []
    const splitErrors: Error[] = []
    const splitDecoder = new ContentLengthStreamDecoder({
      onMessage: (msg) => decodedSplit.push(msg),
      onError: (err) => splitErrors.push(err)
    })

    const combined = Buffer.concat([frame1, frame2])
    const stepPattern = [1, 2, 3, 1, 3, 2]
    let offset = 0
    let stepIndex = 0
    while (offset < combined.length) {
      const size = stepPattern[stepIndex % stepPattern.length]
      splitDecoder.push(new Uint8Array(combined.subarray(offset, offset + size)))
      offset += size
      stepIndex += 1
    }

    expect(splitErrors).toEqual([])
    expect(decodedSplit).toEqual(messages)

    // Second pass: both concatenated frames delivered in a single sticky chunk.
    const decodedSticky: JsonRpcMessage[] = []
    const stickyDecoder = new ContentLengthStreamDecoder({
      onMessage: (msg) => decodedSticky.push(msg)
    })
    stickyDecoder.push(combined)
    expect(decodedSticky).toEqual(messages)
  })

  it('enforces maxFrameBytes and recovers from malformed JSON payloads', () => {
    const recoveredMessages: JsonRpcMessage[] = []
    const jsonErrors: Error[] = []
    const recoveringDecoder = new ContentLengthStreamDecoder({
      onMessage: (msg) => recoveredMessages.push(msg),
      onError: (err) => jsonErrors.push(err)
    })

    const invalidBody = Buffer.from('{bad-json', 'utf8')
    const badFrame = Buffer.concat([
      Buffer.from(`Content-Length: ${invalidBody.length}\r\n\r\n`, 'ascii'),
      invalidBody
    ])
    const validMsg: JsonRpcMessage = { jsonrpc: '2.0', id: 7, result: { ok: true } }
    recoveringDecoder.push(Buffer.concat([badFrame, encodeContentLengthFrame(validMsg)]))

    expect(jsonErrors).toHaveLength(1)
    expect(recoveredMessages).toEqual([validMsg])
    expect(recoveringDecoder.isStopped).toBe(false)

    const limitMessages: JsonRpcMessage[] = []
    const limitErrors: Error[] = []
    const boundedDecoder = new ContentLengthStreamDecoder({
      maxFrameBytes: 32,
      onMessage: (msg) => limitMessages.push(msg),
      onError: (err) => limitErrors.push(err)
    })

    boundedDecoder.push(Buffer.from('Content-Length: 1024\r\n\r\n{"jsonrpc":"2.0"}', 'ascii'))
    boundedDecoder.push(encodeContentLengthFrame(validMsg))

    expect(limitErrors).toHaveLength(1)
    expect(limitErrors[0]?.message).toContain('exceeds maxFrameBytes')
    expect(limitMessages).toEqual([])
    expect(boundedDecoder.isStopped).toBe(true)
  })
})

describe('ContentLengthJsonRpcChannel', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('cancels in-flight requests via AbortSignal, emits $/cancelRequest, and ignores late responses', async () => {
    const clientToServer = new PassThrough()
    const serverToClient = new PassThrough()
    const sentToServer = captureEncodedFrames(clientToServer)

    const channel = new ContentLengthJsonRpcChannel({
      readable: serverToClient,
      writable: clientToServer
    })

    const abortController = new AbortController()
    const cancelledPromise = channel.sendRequest(
      'textDocument/definition',
      { line: 10 },
      { signal: abortController.signal }
    )
    const secondPromise = channel.sendRequest<{ resolved: boolean }>('textDocument/hover', {
      line: 2
    })

    abortController.abort()
    await expect(cancelledPromise).rejects.toMatchObject({ name: 'AbortError' })

    // Late response for cancelled request id=1 must be ignored; response for id=2 resolves normally.
    serverToClient.write(
      encodeContentLengthFrame({ jsonrpc: '2.0', id: 1, result: { late: true } })
    )
    serverToClient.write(
      encodeContentLengthFrame({ jsonrpc: '2.0', id: 2, result: { resolved: true } })
    )
    await expect(secondPromise).resolves.toEqual({ resolved: true })

    expect(sentToServer).toEqual([
      { jsonrpc: '2.0', id: 1, method: 'textDocument/definition', params: { line: 10 } },
      { jsonrpc: '2.0', id: 2, method: 'textDocument/hover', params: { line: 2 } },
      { jsonrpc: '2.0', method: '$/cancelRequest', params: { id: 1 } }
    ])

    const preAborted = new AbortController()
    preAborted.abort()
    await expect(
      channel.sendRequest('textDocument/completion', undefined, { signal: preAborted.signal })
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(sentToServer).toHaveLength(3)

    channel.dispose()
  })

  it('replies to server-initiated requests and returns -32601 when unhandled', async () => {
    const clientToServer = new PassThrough()
    const serverToClient = new PassThrough()
    const sentToServer = captureEncodedFrames(clientToServer)

    const channel = new ContentLengthJsonRpcChannel({
      readable: serverToClient,
      writable: clientToServer
    })

    const unsubscribe = channel.onRequest(async (method, params) => {
      if (method === 'workspace/configuration') {
        return [{ tabSize: 2, params }]
      }
      return null
    })

    serverToClient.write(
      encodeContentLengthFrame({
        jsonrpc: '2.0',
        id: 'cfg-1',
        method: 'workspace/configuration',
        params: { items: [{ section: 'typescript' }] }
      })
    )
    await flushMicrotasks()

    unsubscribe()
    serverToClient.write(
      encodeContentLengthFrame({
        jsonrpc: '2.0',
        id: 'unknown-2',
        method: 'workspace/applyEdit',
        params: {}
      })
    )
    await flushMicrotasks()

    expect(sentToServer).toEqual([
      {
        jsonrpc: '2.0',
        id: 'cfg-1',
        result: [{ tabSize: 2, params: { items: [{ section: 'typescript' }] } }]
      },
      {
        jsonrpc: '2.0',
        id: 'unknown-2',
        error: { code: -32601, message: 'Method not found: workspace/applyEdit' }
      }
    ])

    channel.dispose()
  })

  it('handles timeoutMs, remote errors, notifications, and rejects pending requests on dispose without leaking timers', async () => {
    vi.useFakeTimers()

    const clientToServer = new PassThrough()
    const serverToClient = new PassThrough()
    const sentToServer = captureEncodedFrames(clientToServer)

    const channel = new ContentLengthJsonRpcChannel({
      readable: serverToClient,
      writable: clientToServer
    })

    const notifications: { method: string; params: unknown }[] = []
    channel.onNotification((method, params) => notifications.push({ method, params }))

    const closeReasons: (Error | undefined)[] = []
    channel.onClose((err) => closeReasons.push(err))

    const remoteErrorPromise = channel.sendRequest('textDocument/rename')
    serverToClient.write(
      encodeContentLengthFrame({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32602, message: 'Invalid params', data: { field: 'position' } }
      })
    )
    await expect(remoteErrorPromise).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof JsonRpcRemoteError &&
        err.code === -32602 &&
        err.message === 'Invalid params' &&
        typeof err.data === 'object'
    )

    const timedOutPromise = channel.sendRequest('textDocument/references', undefined, {
      timeoutMs: 250
    })
    vi.advanceTimersByTime(250)
    await expect(timedOutPromise).rejects.toThrow('timed out after 250ms')
    expect(sentToServer.at(-1)).toEqual({
      jsonrpc: '2.0',
      method: '$/cancelRequest',
      params: { id: 2 }
    })

    serverToClient.write(
      encodeContentLengthFrame({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: { uri: 'file:///a.ts', diagnostics: [] }
      })
    )
    expect(notifications).toEqual([
      {
        method: 'textDocument/publishDiagnostics',
        params: { uri: 'file:///a.ts', diagnostics: [] }
      }
    ])

    const pendingA = channel.sendRequest('textDocument/hover', undefined, { timeoutMs: 5_000 })
    const pendingB = channel.sendRequest('textDocument/codeAction', undefined, {
      timeoutMs: 10_000
    })
    expect(vi.getTimerCount()).toBe(2)

    const shutdownError = new Error('LSP server exited')
    channel.dispose(shutdownError)

    await expect(pendingA).rejects.toBe(shutdownError)
    await expect(pendingB).rejects.toBe(shutdownError)
    expect(vi.getTimerCount()).toBe(0)
    expect(closeReasons).toEqual([shutdownError])
  })
})
