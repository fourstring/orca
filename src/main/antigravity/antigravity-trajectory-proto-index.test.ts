import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AntigravityUnsafeStorePathError,
  isWindowsWslUncPath,
  resolveAntigravityAppDataDirForLaunch,
  resolveAntigravityConversationStorePaths
} from './antigravity-conversation-store-paths'
import {
  AntigravityForkBoundaryError,
  AntigravitySchemaUnsupportedError,
  findExecutorMetadataCutoff,
  findGenMetadataCutoff,
  parseExecutorMetadataRecord,
  parseGenMetadataRecord,
  plannerResponsePayloadHasToolCalls,
  rewriteTrajectoryMetadataCascadeId,
  type IndexedBlobRow,
  type IndexedBlobTableReader
} from './antigravity-trajectory-proto-index'

function arrayReader(rows: readonly IndexedBlobRow[]): IndexedBlobTableReader {
  const sorted = [...rows].sort((a, b) => a.idx - b.idx)
  return {
    bounds: () =>
      sorted.length === 0 ? null : { minIdx: sorted[0]!.idx, maxIdx: sorted.at(-1)!.idx },
    atOrAfter: (idx) => sorted.find((r) => r.idx >= idx) ?? null,
    atOrBefore: (idx) => {
      for (let i = sorted.length - 1; i >= 0; i -= 1) {
        if (sorted[i]!.idx <= idx) {
          return sorted[i]!
        }
      }
      return null
    }
  }
}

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
  it('resolves appDataDir using Go last-flag > HOME/USERPROFILE precedence', () => {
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
    ).toBe(join('/home/u', '.gemini', 'antigravity-cli'))

    expect(
      resolveAntigravityAppDataDirForLaunch(
        {
          args: [
            'acp',
            '--gemini-dir=/first',
            '--app-data-dir=first-app',
            '--gemini-dir=/second',
            '--app-data-dir=second-app'
          ],
          env: { HOME: '/home/u' }
        },
        '/fallback'
      )
    ).toBe(join('/second', 'second-app'))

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
    expect(
      isWindowsWslUncPath('\\\\?\\UNC\\wsl.localhost\\Ubuntu\\home\\u\\.gemini', 'win32')
    ).toBe(true)
    expect(isWindowsWslUncPath('\\\\?\\UNC\\wsl$\\Ubuntu\\home\\u\\.gemini', 'win32')).toBe(true)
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

  it('detects tool_calls across repeated PLANNER_RESPONSE field 20 chunks', () => {
    const withTools = Uint8Array.from([
      ...encodeVarintField(1, 15),
      ...encodeVarintField(4, 3),
      ...encodeBytesField(20, [
        ...encodeStringField(3, 'thinking'),
        ...encodeBytesField(7, encodeStringField(2, 'run_command'))
      ])
    ])
    const splitChunks = Uint8Array.from([
      ...encodeVarintField(1, 15),
      ...encodeVarintField(4, 3),
      ...encodeBytesField(20, encodeBytesField(7, encodeStringField(2, 'read_file'))),
      ...encodeBytesField(20, encodeStringField(1, 'trailing prose chunk'))
    ])
    const finalReply = Uint8Array.from([
      ...encodeVarintField(1, 15),
      ...encodeVarintField(4, 3),
      ...encodeBytesField(20, encodeStringField(1, 'Final answer text'))
    ])
    expect(plannerResponsePayloadHasToolCalls(withTools)).toBe(true)
    expect(plannerResponsePayloadHasToolCalls(splitChunks)).toBe(true)
    expect(plannerResponsePayloadHasToolCalls(finalReply)).toBe(false)
    expect(plannerResponsePayloadHasToolCalls(Uint8Array.from([0xff, 0xff, 0xff]))).toBeNull()
  })

  it('rewrites trajectory_metadata_blob field 6 cascade_id only when matching sourceSessionId', () => {
    const src = '11111111-1111-4111-8111-111111111111'
    const dst = '22222222-2222-4222-8222-222222222222'
    const blob = Uint8Array.from([
      ...encodeStringField(1, 'workspace-uri'),
      ...encodeStringField(6, src),
      ...encodeVarintField(9, 42)
    ])
    const expected = Uint8Array.from([
      ...encodeStringField(1, 'workspace-uri'),
      ...encodeStringField(6, dst),
      ...encodeVarintField(9, 42)
    ])
    expect(rewriteTrajectoryMetadataCascadeId(blob, src, dst)).toEqual(expected)
    expect(rewriteTrajectoryMetadataCascadeId(blob, 'other-id', dst)).toEqual(blob)
    expect(
      rewriteTrajectoryMetadataCascadeId(Uint8Array.from([0xff, 0xff, 0xff]), src, dst)
    ).toBeNull()
  })

  it('binary-searches gen_metadata and executor_metadata cutoffs over sparse idx keys and empty gen rows', () => {
    const genRows: IndexedBlobRow[] = [
      { idx: 10, data: makeGenBlob([1, 2, 3], 't1') },
      { idx: 20, data: makeGenBlob([], 't1-empty') },
      { idx: 30, data: makeGenBlob([4, 5, 6], 't1') },
      { idx: 45, data: makeGenBlob([7, 8], 't2') },
      { idx: 90, data: makeGenBlob([9, 10, 11], 't3') }
    ]
    const genCutoff = findGenMetadataCutoff(arrayReader(genRows), 8, 11)
    expect(genCutoff).toEqual({ maxGenIdx: 45 })

    const execRows: IndexedBlobRow[] = [
      { idx: 5, data: makeExecBlob(6, 't1') },
      { idx: 15, data: makeExecBlob(8, 't2') },
      { idx: 40, data: makeExecBlob(11, 't3') }
    ]
    const execCutoff = findExecutorMetadataCutoff(
      arrayReader(execRows),
      8,
      11,
      new Set(['t1', 't2'])
    )
    expect(execCutoff).toEqual({ maxExecIdx: 15 })

    // If executor turn_id is not in retained gen turn_ids, step back cleanly.
    const trimmedExec = findExecutorMetadataCutoff(arrayReader(execRows), 8, 11, new Set(['t1']))
    expect(trimmedExec).toEqual({ maxExecIdx: 5 })
  })

  it('classifies malformed/missing protobuf fields as schema errors and out-of-range steps as boundary errors', () => {
    const noStepGen: IndexedBlobRow[] = [{ idx: 0, data: makeGenBlob([], 't1') }]
    expect(() => findGenMetadataCutoff(arrayReader(noStepGen), 5, 10)).toThrow(
      AntigravitySchemaUnsupportedError
    )

    const oobGen: IndexedBlobRow[] = [{ idx: 0, data: makeGenBlob([1, 99], 't1') }]
    expect(() => findGenMetadataCutoff(arrayReader(oobGen), 5, 10)).toThrow(
      AntigravityForkBoundaryError
    )

    const missingExec: IndexedBlobRow[] = [{ idx: 0, data: makeExecBlob(null, 't1') }]
    expect(() => findExecutorMetadataCutoff(arrayReader(missingExec), 5, 10)).toThrow(
      AntigravitySchemaUnsupportedError
    )

    const oobExec: IndexedBlobRow[] = [{ idx: 0, data: makeExecBlob(42, 't1') }]
    expect(() => findExecutorMetadataCutoff(arrayReader(oobExec), 5, 10)).toThrow(
      AntigravityForkBoundaryError
    )
  })
})
