// Zero-dependency protobuf wire reader for Antigravity trajectory metadata cutoff indexing.

export class AntigravitySchemaUnsupportedError extends Error {
  override readonly name = 'AntigravitySchemaUnsupportedError'
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: false })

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

type ProtoField = {
  field: number
  wire: number
  varint?: number
  bytes?: Uint8Array
}

/** Walk every top-level protobuf field; returns false on malformed or truncated wire data. */
function walkProtoFields(buf: Uint8Array, onField: (field: ProtoField) => boolean | void): boolean {
  let offset = 0
  while (offset < buf.length) {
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
      if (onField({ field, wire, varint: val.value }) === false) {
        return true
      }
    } else if (wire === 1 || wire === 5) {
      const width = wire === 1 ? 8 : 4
      if (offset + width > buf.length) {
        return false
      }
      offset += width
    } else if (wire === 2) {
      const len = readVarint(buf, offset)
      if (!len || len.next + len.value > buf.length) {
        return false
      }
      const bytes = buf.subarray(len.next, len.next + len.value)
      offset = len.next + len.value
      if (onField({ field, wire, bytes }) === false) {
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

/** Inspect a `PLANNER_RESPONSE` step payload: outer field 20 -> repeated inner field 7 (`tool_calls`). */
export function plannerResponsePayloadHasToolCalls(stepPayload: Uint8Array): boolean | null {
  let plannerPayload: Uint8Array | null = null
  const outerOk = walkProtoFields(stepPayload, ({ field, wire, bytes }) => {
    if (field === 20 && wire === 2 && bytes) {
      plannerPayload = bytes
    }
  })
  if (!outerOk) {
    return null
  }
  if (!plannerPayload) {
    return false
  }
  let hasToolCalls = false
  const innerOk = walkProtoFields(plannerPayload, ({ field, wire }) => {
    if (field === 7 && wire === 2) {
      hasToolCalls = true
      return false
    }
    return undefined
  })
  return innerOk ? hasToolCalls : null
}

export type IndexedBlobRow = {
  idx: number
  data: Uint8Array
}

function findNearestPopulatedGen(
  lo: number,
  hi: number,
  mid: number,
  probe: (pos: number) => { idx: number; parsed: ParsedGenMetadata }
): { pos: number; entry: { idx: number; parsed: ParsedGenMetadata } } | null {
  for (let delta = 1; mid - delta >= lo || mid + delta <= hi; delta += 1) {
    for (const pos of [mid - delta, mid + delta]) {
      if (pos >= lo && pos <= hi) {
        const entry = probe(pos)
        if (entry.parsed.stepIndices.length > 0) {
          return { pos, entry }
        }
      }
    }
  }
  return null
}

/** Binary-search `gen_metadata` sorted by `idx` for the largest row with non-empty `max(field 2) <= cutStepIdx`. */
export function findGenMetadataCutoff(
  count: number,
  readAt: (pos: number) => IndexedBlobRow,
  cutStepIdx: number,
  maxSourceStepIdx: number
): { maxGenIdx: number; keptPos: number } {
  if (count === 0) {
    return { maxGenIdx: -1, keptPos: -1 }
  }
  const cache = new Map<number, { idx: number; parsed: ParsedGenMetadata }>()
  let sawValidStep = false
  const probe = (pos: number) => {
    const hit = cache.get(pos)
    if (hit) {
      return hit
    }
    const row = readAt(pos)
    const parsed = parseGenMetadataRecord(row.data)
    if (parsed.malformed) {
      throw new AntigravitySchemaUnsupportedError(
        `Antigravity gen_metadata row ${row.idx} has unsupported protobuf encoding.`
      )
    }
    if (parsed.stepIndices.length > 0) {
      if (parsed.maxStepIdx > maxSourceStepIdx) {
        throw new AntigravitySchemaUnsupportedError(
          `Antigravity gen_metadata row ${row.idx} references step ${parsed.maxStepIdx} beyond source max ${maxSourceStepIdx}.`
        )
      }
      sawValidStep = true
    }
    const entry = { idx: row.idx, parsed }
    cache.set(pos, entry)
    return entry
  }

  let lo = 0
  let hi = count - 1
  let bestPos = -1
  let bestIdx = -1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    let pivot = mid
    let entry = probe(pivot)
    if (entry.parsed.stepIndices.length === 0) {
      const found = findNearestPopulatedGen(lo, hi, mid, probe)
      if (!found) {
        break
      }
      pivot = found.pos
      entry = found.entry
    }
    if (entry.parsed.maxStepIdx <= cutStepIdx) {
      bestPos = pivot
      bestIdx = entry.idx
      lo = pivot + 1
    } else {
      hi = pivot - 1
    }
  }
  if (!sawValidStep) {
    throw new AntigravitySchemaUnsupportedError(
      'Antigravity gen_metadata contains no recognizable step index fields.'
    )
  }
  return { maxGenIdx: bestIdx, keptPos: bestPos }
}

/** Binary-search `executor_metadata` sorted by `idx` for the largest row with `field 3 <= cutStepIdx`. */
export function findExecutorMetadataCutoff(
  count: number,
  readAt: (pos: number) => IndexedBlobRow,
  cutStepIdx: number,
  maxSourceStepIdx: number,
  retainedGenTurnIds?: ReadonlySet<string>
): { maxExecIdx: number; keptPos: number } {
  if (count === 0) {
    return { maxExecIdx: -1, keptPos: -1 }
  }
  const cache = new Map<number, { idx: number; parsed: ParsedExecutorMetadata }>()
  const probe = (pos: number) => {
    const hit = cache.get(pos)
    if (hit) {
      return hit
    }
    const row = readAt(pos)
    const parsed = parseExecutorMetadataRecord(row.data)
    if (parsed.malformed || parsed.lastStepIdx === null) {
      throw new AntigravitySchemaUnsupportedError(
        `Antigravity executor_metadata row ${row.idx} is malformed or missing lastStepIdx field 3.`
      )
    }
    if (parsed.lastStepIdx > maxSourceStepIdx) {
      throw new AntigravitySchemaUnsupportedError(
        `Antigravity executor_metadata row ${row.idx} references step ${parsed.lastStepIdx} beyond source max ${maxSourceStepIdx}.`
      )
    }
    const entry = { idx: row.idx, parsed }
    cache.set(pos, entry)
    return entry
  }

  let lo = 0
  let hi = count - 1
  let bestPos = -1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    if (probe(mid).parsed.lastStepIdx! <= cutStepIdx) {
      bestPos = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  if (retainedGenTurnIds && retainedGenTurnIds.size > 0) {
    while (bestPos >= 0) {
      const turnId = probe(bestPos).parsed.turnId
      if (!turnId || retainedGenTurnIds.has(turnId)) {
        break
      }
      bestPos -= 1
    }
  }
  return bestPos >= 0
    ? { maxExecIdx: probe(bestPos).idx, keptPos: bestPos }
    : { maxExecIdx: -1, keptPos: -1 }
}
