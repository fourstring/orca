import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AntigravityUnsafeStorePathError,
  isWindowsWslUncPath,
  resolveAntigravityAppDataDirForLaunch,
  resolveAntigravityConversationStorePaths
} from './antigravity-conversation-store-paths'
import {
  AntigravitySchemaUnsupportedError,
  findExecutorMetadataCutoff,
  findGenMetadataCutoff,
  parseExecutorMetadataRecord,
  parseGenMetadataRecord,
  plannerResponsePayloadHasToolCalls,
  type IndexedBlobRow
} from './antigravity-trajectory-proto-index'

function encodeVarint(value: number): number[] {
  const bytes: number[] = []
  let v = BigInt(value)
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  bytes.push(Number(v))
  return bytes
}

function encodeVarintField(field: number, value: number): number[] {
  return [...encodeVarint((field << 3) | 0), ...encodeVarint(value)]
}

function encodeBytesField(field: number, payload: Uint8Array | number[]): number[] {
  const bytes = Array.from(payload)
  return [...encodeVarint((field << 3) | 2), ...encodeVarint(bytes.length), ...bytes]
}

function encodeStringField(field: number, value: string): number[] {
  return encodeBytesField(field, Buffer.from(value, 'utf8'))
}

function makeGenBlob(stepIndices: number[], turnId?: string): Uint8Array {
  const packed = stepIndices.flatMap(encodeVarint)
  return Uint8Array.from([
    ...(packed.length > 0 ? encodeBytesField(2, packed) : []),
    ...(turnId ? encodeStringField(4, turnId) : []),
    // Extra unknown fields must be skipped safely without affecting decoding.
    ...encodeBytesField(8, Buffer.from('opaque-signature-bytes')),
    ...encodeVarintField(12, 999)
  ])
}

function makeExecBlob(lastStepIdx: number | null, turnId?: string): Uint8Array {
  return Uint8Array.from([
    ...encodeVarintField(1, 4),
    ...(lastStepIdx !== null ? encodeVarintField(3, lastStepIdx) : []),
    ...(turnId ? encodeStringField(9, turnId) : []),
    ...encodeBytesField(10, Buffer.from('opaque-executor-state'))
  ])
}

describe('antigravity-conversation-store-paths', () => {
  it('resolves appDataDir using Go flag > GEMINI_HOME > HOME/USERPROFILE precedence', () => {
    expect(
      resolveAntigravityAppDataDirForLaunch(
        {
          args: ['acp', '--gemini-dir=/custom/gemini', '--app-data-dir=custom-cli'],
          env: { GEMINI_HOME: '/env/gemini', HOME: '/home/u' }
        },
        '/fallback'
      )
    ).toBe(join('/custom/gemini', 'custom-cli'))

    expect(
      resolveAntigravityAppDataDirForLaunch(
        { args: ['acp'], env: { GEMINI_HOME: '/env/gemini', HOME: '/home/u' } },
        '/fallback'
      )
    ).toBe(join('/env/gemini', 'antigravity-cli'))

    expect(
      resolveAntigravityAppDataDirForLaunch(
        { args: ['acp', '-gemini_dir', '/single/dash'], env: {} },
        '/fallback'
      )
    ).toBe(join('/single/dash', 'antigravity-cli'))
  })

  it('rejects path-traversal conversation IDs and Windows WSL UNC SQLite paths', () => {
    for (const badId of ['', '../escape', 'a/b', 'a\\b', '.hidden', '-dash', 'id\0null']) {
      expect(() => resolveAntigravityConversationStorePaths('/tmp/agy', badId, 'linux')).toThrow(
        AntigravityUnsafeStorePathError
      )
    }

    expect(isWindowsWslUncPath('\\\\wsl.localhost\\Ubuntu\\home\\u\\.gemini', 'win32')).toBe(true)
    expect(isWindowsWslUncPath('\\\\wsl$\\Ubuntu\\home\\u\\.gemini', 'win32')).toBe(true)
    expect(isWindowsWslUncPath('//wsl.localhost/Ubuntu/home/u/.gemini', 'win32')).toBe(true)
    expect(isWindowsWslUncPath('\\\\wsl.localhost\\Ubuntu\\home\\u', 'linux')).toBe(false)

    expect(() =>
      resolveAntigravityConversationStorePaths(
        '\\\\wsl.localhost\\Ubuntu\\home\\u\\.gemini\\antigravity-cli',
        '12345678-1234-1234-1234-1234567890ab',
        'win32'
      )
    ).toThrow(AntigravityUnsafeStorePathError)
  })
})

describe('antigravity-trajectory-proto-index', () => {
  it('decodes gen_metadata packed varints (including multi-byte varints > 127) and turn_id', () => {
    const blob = makeGenBlob([127, 128, 300, 1791], 'turn-uuid-1')
    expect(parseGenMetadataRecord(blob)).toEqual({
      stepIndices: [127, 128, 300, 1791],
      maxStepIdx: 1791,
      turnId: 'turn-uuid-1',
      malformed: false
    })
  })

  it('decodes executor_metadata lastStepIdx and turn_id while skipping unknown fields', () => {
    const blob = makeExecBlob(142, 'turn-uuid-2')
    expect(parseExecutorMetadataRecord(blob)).toEqual({
      lastStepIdx: 142,
      turnId: 'turn-uuid-2',
      malformed: false
    })
  })

  it('detects tool_calls in PLANNER_RESPONSE step_payload field 20 -> field 7', () => {
    const withTools = Uint8Array.from([
      ...encodeVarintField(1, 15),
      ...encodeVarintField(4, 3),
      ...encodeBytesField(20, [
        ...encodeStringField(3, 'thinking'),
        ...encodeBytesField(7, encodeStringField(2, 'run_command'))
      ])
    ])
    const finalReply = Uint8Array.from([
      ...encodeVarintField(1, 15),
      ...encodeVarintField(4, 3),
      ...encodeBytesField(20, encodeStringField(1, 'Final answer text'))
    ])
    expect(plannerResponsePayloadHasToolCalls(withTools)).toBe(true)
    expect(plannerResponsePayloadHasToolCalls(finalReply)).toBe(false)
    expect(plannerResponsePayloadHasToolCalls(Uint8Array.from([0xff, 0xff, 0xff]))).toBeNull()
  })

  it('binary-searches gen_metadata and executor_metadata cutoffs, handling occasional empty gen rows', () => {
    const genRows: IndexedBlobRow[] = [
      { idx: 0, data: makeGenBlob([1, 2, 3], 't1') },
      { idx: 1, data: makeGenBlob([], 't1-empty') },
      { idx: 2, data: makeGenBlob([4, 5, 6], 't1') },
      { idx: 3, data: makeGenBlob([7, 8], 't2') },
      { idx: 4, data: makeGenBlob([9, 10, 11], 't3') }
    ]
    const genCutoff = findGenMetadataCutoff(genRows.length, (i) => genRows[i]!, 8, 11)
    expect(genCutoff).toEqual({ maxGenIdx: 3, keptPos: 3 })

    const execRows: IndexedBlobRow[] = [
      { idx: 0, data: makeExecBlob(6, 't1') },
      { idx: 1, data: makeExecBlob(8, 't2') },
      { idx: 2, data: makeExecBlob(11, 't3') }
    ]
    const execCutoff = findExecutorMetadataCutoff(
      execRows.length,
      (i) => execRows[i]!,
      8,
      11,
      new Set(['t1', 't2'])
    )
    expect(execCutoff).toEqual({ maxExecIdx: 1, keptPos: 1 })

    // If executor turn_id is not in retained gen turn_ids, step back cleanly.
    const trimmedExec = findExecutorMetadataCutoff(
      execRows.length,
      (i) => execRows[i]!,
      8,
      11,
      new Set(['t1'])
    )
    expect(trimmedExec).toEqual({ maxExecIdx: 0, keptPos: 0 })
  })

  it('throws AntigravitySchemaUnsupportedError when protobuf fields are missing, malformed, or out of range', () => {
    const noStepGen: IndexedBlobRow[] = [{ idx: 0, data: makeGenBlob([], 't1') }]
    expect(() => findGenMetadataCutoff(1, (i) => noStepGen[i]!, 5, 10)).toThrow(
      AntigravitySchemaUnsupportedError
    )

    const oobGen: IndexedBlobRow[] = [{ idx: 0, data: makeGenBlob([1, 99], 't1') }]
    expect(() => findGenMetadataCutoff(1, (i) => oobGen[i]!, 5, 10)).toThrow(
      AntigravitySchemaUnsupportedError
    )

    const missingExec: IndexedBlobRow[] = [{ idx: 0, data: makeExecBlob(null, 't1') }]
    expect(() => findExecutorMetadataCutoff(1, (i) => missingExec[i]!, 5, 10)).toThrow(
      AntigravitySchemaUnsupportedError
    )

    const oobExec: IndexedBlobRow[] = [{ idx: 0, data: makeExecBlob(42, 't1') }]
    expect(() => findExecutorMetadataCutoff(1, (i) => oobExec[i]!, 5, 10)).toThrow(
      AntigravitySchemaUnsupportedError
    )
  })
})
