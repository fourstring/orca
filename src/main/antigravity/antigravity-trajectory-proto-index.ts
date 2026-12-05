// O(log N) B-tree `idx`-range cutoff indexer for Antigravity trajectory metadata tables.

import {
  parseExecutorMetadataRecord,
  parseGenMetadataRecord,
  plannerResponsePayloadHasToolCalls,
  rewriteTrajectoryMetadataCascadeId,
  type ParsedExecutorMetadata,
  type ParsedGenMetadata
} from './antigravity-trajectory-proto-wire'

export {
  parseExecutorMetadataRecord,
  parseGenMetadataRecord,
  plannerResponsePayloadHasToolCalls,
  rewriteTrajectoryMetadataCascadeId,
  type ParsedExecutorMetadata,
  type ParsedGenMetadata
}

export class AntigravitySchemaUnsupportedError extends Error {
  override readonly name = 'AntigravitySchemaUnsupportedError'
}

export class AntigravityForkBoundaryError extends Error {
  override readonly name = 'AntigravityForkBoundaryError'
}

export type IndexedBlobRow = {
  idx: number
  data: Uint8Array
}

export type IndexedBlobTableReader = {
  bounds: () => { minIdx: number; maxIdx: number } | null
  atOrAfter: (idx: number) => IndexedBlobRow | null
  atOrBefore: (idx: number) => IndexedBlobRow | null
}

function seekInRange(
  reader: IndexedBlobTableReader,
  loIdx: number,
  hiIdx: number,
  midIdx: number
): IndexedBlobRow | null {
  const forward = reader.atOrAfter(midIdx)
  if (forward && forward.idx <= hiIdx) {
    return forward
  }
  const backward = reader.atOrBefore(midIdx - 1)
  return backward && backward.idx >= loIdx ? backward : null
}

function findNearestPopulatedGenRow(
  reader: IndexedBlobTableReader,
  loIdx: number,
  hiIdx: number,
  originIdx: number,
  inspect: (row: IndexedBlobRow) => ParsedGenMetadata
): { row: IndexedBlobRow; parsed: ParsedGenMetadata } | null {
  let leftCursor = originIdx - 1
  let rightCursor = originIdx + 1
  while (leftCursor >= loIdx || rightCursor <= hiIdx) {
    if (leftCursor >= loIdx) {
      const left = reader.atOrBefore(leftCursor)
      if (left && left.idx >= loIdx) {
        const parsed = inspect(left)
        if (parsed.stepIndices.length > 0) {
          return { row: left, parsed }
        }
        leftCursor = left.idx - 1
      } else {
        leftCursor = loIdx - 1
      }
    }
    if (rightCursor <= hiIdx) {
      const right = reader.atOrAfter(rightCursor)
      if (right && right.idx <= hiIdx) {
        const parsed = inspect(right)
        if (parsed.stepIndices.length > 0) {
          return { row: right, parsed }
        }
        rightCursor = right.idx + 1
      } else {
        rightCursor = hiIdx + 1
      }
    }
  }
  return null
}

/** O(log N) B-tree `idx`-range search on `gen_metadata` for largest row with `max(field 2) <= cutStepIdx`. */
export function findGenMetadataCutoff(
  reader: IndexedBlobTableReader,
  cutStepIdx: number,
  maxSourceStepIdx: number
): { maxGenIdx: number } {
  const range = reader.bounds()
  if (!range) {
    return { maxGenIdx: -1 }
  }
  const cache = new Map<number, ParsedGenMetadata>()
  let sawValidStep = false
  const inspect = (row: IndexedBlobRow): ParsedGenMetadata => {
    const hit = cache.get(row.idx)
    if (hit) {
      return hit
    }
    const parsed = parseGenMetadataRecord(row.data)
    if (parsed.malformed) {
      throw new AntigravitySchemaUnsupportedError(
        `Antigravity gen_metadata row ${row.idx} has unsupported protobuf encoding.`
      )
    }
    if (parsed.stepIndices.length > 0) {
      if (parsed.maxStepIdx > maxSourceStepIdx) {
        throw new AntigravityForkBoundaryError(
          `Antigravity gen_metadata row ${row.idx} references step ${parsed.maxStepIdx} beyond source max ${maxSourceStepIdx}.`
        )
      }
      sawValidStep = true
    }
    cache.set(row.idx, parsed)
    return parsed
  }

  let loIdx = range.minIdx
  let hiIdx = range.maxIdx
  let bestIdx = -1
  while (loIdx <= hiIdx) {
    const midIdx = Math.floor((loIdx + hiIdx) / 2)
    let row = seekInRange(reader, loIdx, hiIdx, midIdx)
    if (!row) {
      break
    }
    let parsed = inspect(row)
    if (parsed.stepIndices.length === 0) {
      const found = findNearestPopulatedGenRow(reader, loIdx, hiIdx, row.idx, inspect)
      if (!found) {
        break
      }
      row = found.row
      parsed = found.parsed
    }
    if (parsed.maxStepIdx <= cutStepIdx) {
      bestIdx = row.idx
      loIdx = row.idx + 1
    } else {
      hiIdx = row.idx - 1
    }
  }
  if (!sawValidStep) {
    throw new AntigravitySchemaUnsupportedError(
      'Antigravity gen_metadata contains no recognizable step index fields.'
    )
  }
  return { maxGenIdx: bestIdx }
}

/** O(log N) B-tree `idx`-range search on `executor_metadata` for largest row with `field 3 <= cutStepIdx`. */
export function findExecutorMetadataCutoff(
  reader: IndexedBlobTableReader,
  cutStepIdx: number,
  maxSourceStepIdx: number,
  retainedGenTurnIds?: ReadonlySet<string>
): { maxExecIdx: number } {
  const range = reader.bounds()
  if (!range) {
    return { maxExecIdx: -1 }
  }
  const cache = new Map<number, ParsedExecutorMetadata>()
  const inspect = (row: IndexedBlobRow): ParsedExecutorMetadata => {
    const hit = cache.get(row.idx)
    if (hit) {
      return hit
    }
    const parsed = parseExecutorMetadataRecord(row.data)
    if (parsed.malformed || parsed.lastStepIdx === null) {
      throw new AntigravitySchemaUnsupportedError(
        `Antigravity executor_metadata row ${row.idx} is malformed or missing lastStepIdx field 3.`
      )
    }
    if (parsed.lastStepIdx > maxSourceStepIdx) {
      throw new AntigravityForkBoundaryError(
        `Antigravity executor_metadata row ${row.idx} references step ${parsed.lastStepIdx} beyond source max ${maxSourceStepIdx}.`
      )
    }
    cache.set(row.idx, parsed)
    return parsed
  }

  let loIdx = range.minIdx
  let hiIdx = range.maxIdx
  let bestRow: IndexedBlobRow | null = null
  while (loIdx <= hiIdx) {
    const midIdx = Math.floor((loIdx + hiIdx) / 2)
    const row = seekInRange(reader, loIdx, hiIdx, midIdx)
    if (!row) {
      break
    }
    if (inspect(row).lastStepIdx! <= cutStepIdx) {
      bestRow = row
      loIdx = row.idx + 1
    } else {
      hiIdx = row.idx - 1
    }
  }
  if (bestRow && retainedGenTurnIds && retainedGenTurnIds.size > 0) {
    let cursor: IndexedBlobRow | null = bestRow
    while (cursor) {
      const turnId = inspect(cursor).turnId
      if (!turnId || retainedGenTurnIds.has(turnId)) {
        break
      }
      cursor = reader.atOrBefore(cursor.idx - 1)
    }
    bestRow = cursor
  }
  return { maxExecIdx: bestRow ? bestRow.idx : -1 }
}
