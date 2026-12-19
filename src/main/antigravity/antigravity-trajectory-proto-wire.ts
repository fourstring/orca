// Zero-dependency protobuf wire helpers for Antigravity trajectory records.

const utf8Decoder = new TextDecoder('utf-8', { fatal: false })
const utf8Encoder = new TextEncoder()

function readVarint(buf: Uint8Array, offset: number): { value: number; next: number } | null {
  let result = 0n
  let shift = 0n
  let pos = offset
  for (let bytes = 0; pos < buf.length && bytes < 10; bytes += 1) {
    const byte = buf[pos]!
    pos += 1
    result |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) {
      const value =
        result > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(result)
      return { value, next: pos }
    }
    shift += 7n
  }
  return null
}

function encodeVarint(value: number): Uint8Array {
  const bytes: number[] = []
  let v = BigInt(value)
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  bytes.push(Number(v))
  return Uint8Array.from(bytes)
}

type ProtoField = {
  field: number
  wire: number
  start: number
  end: number
  varint?: number
  bytes?: Uint8Array
}

/** Walk every top-level protobuf field; returns false on malformed or truncated wire data. */
function walkProtoFields(buf: Uint8Array, onField: (field: ProtoField) => boolean | void): boolean {
  let offset = 0
  while (offset < buf.length) {
    const start = offset
    const tag = readVarint(buf, offset)
    if (!tag || tag.value === 0) {
      return false
    }
    offset = tag.next
    const field = Math.floor(tag.value / 8)
    const wire = tag.value & 7
    if (wire === 0) {
      const val = readVarint(buf, offset)
      if (!val) {
        return false
      }
      offset = val.next
      if (onField({ field, wire, start, end: offset, varint: val.value }) === false) {
        return true
      }
    } else if (wire === 1 || wire === 5) {
      const width = wire === 1 ? 8 : 4
      if (offset + width > buf.length) {
        return false
      }
      offset += width
      if (onField({ field, wire, start, end: offset }) === false) {
        return true
      }
    } else if (wire === 2) {
      const len = readVarint(buf, offset)
      if (!len || len.next + len.value > buf.length) {
        return false
      }
      const bytes = buf.subarray(len.next, len.next + len.value)
      offset = len.next + len.value
      if (onField({ field, wire, start, end: offset, bytes }) === false) {
        return true
      }
    } else {
      return false
    }
  }
  return true
}

export type ParsedGenMetadata = {
  stepIndices: number[]
  maxStepIdx: number
  turnId: string | null
  malformed: boolean
}

/** Parse `gen_metadata.data`: field 2 (packed/repeated varints step indices) and field 4 (turn_id). */
export function parseGenMetadataRecord(data: Uint8Array): ParsedGenMetadata {
  const stepIndices: number[] = []
  let maxStepIdx = -1
  let turnId: string | null = null
  let packedMalformed = false
  const pushIdx = (idx: number): void => {
    stepIndices.push(idx)
    if (idx > maxStepIdx) {
      maxStepIdx = idx
    }
  }
  const ok = walkProtoFields(data, ({ field, wire, varint, bytes }) => {
    if (field === 2 && wire === 2 && bytes) {
      let pos = 0
      while (pos < bytes.length) {
        const parsed = readVarint(bytes, pos)
        if (!parsed || parsed.next > bytes.length) {
          packedMalformed = true
          return false
        }
        pushIdx(parsed.value)
        pos = parsed.next
      }
    } else if (field === 2 && wire === 0 && varint !== undefined) {
      pushIdx(varint)
    } else if (field === 4 && wire === 2 && bytes) {
      turnId = utf8Decoder.decode(bytes)
    }
    return undefined
  })
  return { stepIndices, maxStepIdx, turnId, malformed: !ok || packedMalformed }
}

export type ParsedExecutorMetadata = {
  lastStepIdx: number | null
  turnId: string | null
  malformed: boolean
}

/** Parse `executor_metadata.data`: field 3 (lastStepIdx varint) and field 9 (turn_id string). */
export function parseExecutorMetadataRecord(data: Uint8Array): ParsedExecutorMetadata {
  let lastStepIdx: number | null = null
  let turnId: string | null = null
  const ok = walkProtoFields(data, ({ field, wire, varint, bytes }) => {
    if (field === 3 && wire === 0 && varint !== undefined) {
      lastStepIdx = varint
    } else if (field === 9 && wire === 2 && bytes) {
      turnId = utf8Decoder.decode(bytes)
    }
  })
  return { lastStepIdx, turnId, malformed: !ok }
}

/** Inspect every `PLANNER_RESPONSE` field 20 chunk for repeated inner field 7 (`tool_calls`). */
export function plannerResponsePayloadHasToolCalls(stepPayload: Uint8Array): boolean | null {
  let hasToolCalls = false
  let innerMalformed = false
  const outerOk = walkProtoFields(stepPayload, ({ field, wire, bytes }) => {
    if (field !== 20 || wire !== 2 || !bytes) {
      return undefined
    }
    const innerOk = walkProtoFields(bytes, (inner) => {
      if (inner.field === 7 && inner.wire === 2) {
        hasToolCalls = true
        return false
      }
      return undefined
    })
    if (!innerOk) {
      innerMalformed = true
      return false
    }
    return hasToolCalls ? false : undefined
  })
  return !outerOk || innerMalformed ? null : hasToolCalls
}

/** Rewrite top-level field 6 (`cascade_id`) in `trajectory_metadata_blob` when matching `sourceSessionId`; null if malformed. */
export function rewriteTrajectoryMetadataCascadeId(
  data: Uint8Array,
  sourceSessionId: string,
  newSessionId: string
): Uint8Array<ArrayBuffer> | null {
  const chunks: Uint8Array[] = []
  let changed = false
  const newBytes = utf8Encoder.encode(newSessionId)
  const field6Header = Uint8Array.from([(6 << 3) | 2, ...encodeVarint(newBytes.length)])
  const ok = walkProtoFields(data, ({ field, wire, start, end, bytes }) => {
    if (field === 6 && wire === 2 && bytes && utf8Decoder.decode(bytes) === sourceSessionId) {
      chunks.push(field6Header, newBytes)
      changed = true
    } else {
      chunks.push(data.subarray(start, end))
    }
  })
  if (!ok) {
    return null
  }
  if (!changed) {
    return new Uint8Array(data)
  }
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.length
  }
  return out
}
