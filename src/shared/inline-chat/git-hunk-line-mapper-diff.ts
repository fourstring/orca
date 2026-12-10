import { diffArrays } from 'diff'
import type { InlineChatLineDiffHunk } from './inline-chat-types'

/**
 * Cap shared-line edit distance below Git xdiff's XDL_MAX_COST_MIN (256 half-distance)
 * cutoff so JS never anchors lines that Git's non-minimal Myers fallback might drop.
 */
const MAX_EXACT_SHARED_EDIT_DISTANCE = 250

/** Matches Git xdiff's minimum provisional-discard frequency floor (xdl_cleanup_records). */
const HIGH_FREQUENCY_LINE_THRESHOLD = 5

function countLineOccurrences(lines: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const line of lines) {
    counts.set(line, (counts.get(line) ?? 0) + 1)
  }
  return counts
}

function extractMatchingLines(
  lines: readonly string[],
  shouldKeep: (line: string, index: number) => boolean
): { subset: string[]; indices: number[] } {
  const subset: string[] = []
  const indices: number[] = []
  for (let i = 0; i < lines.length; i += 1) {
    if (shouldKeep(lines[i], i)) {
      subset.push(lines[i])
      indices.push(i)
    }
  }
  return { subset, indices }
}

function backtrackExtremeShortestPath(
  oldLines: readonly string[],
  newLines: readonly string[],
  trace: readonly Int32Array[],
  exactD: number,
  preferHighK: boolean
): Int32Array {
  const matches = new Int32Array(oldLines.length).fill(-1)
  let x = oldLines.length
  let y = newLines.length
  let d = exactD
  while (x > 0 || y > 0) {
    const k = x - y
    const prev = d > 0 ? trace[d - 1] : null
    const canInsert = prev !== null && y > 0 && k < d && prev[(k + d) >> 1] >= x
    const canDelete = prev !== null && x > 0 && k > -d && prev[(k + d - 2) >> 1] >= x - 1
    if (preferHighK && canInsert) {
      y -= 1
      d -= 1
    } else if (!preferHighK && canDelete) {
      x -= 1
      d -= 1
    } else if (x > 0 && y > 0 && oldLines[x - 1] === newLines[y - 1]) {
      matches[x - 1] = y - 1
      x -= 1
      y -= 1
    } else {
      x -= preferHighK ? 1 : 0
      y -= preferHighK ? 0 : 1
      d -= 1
    }
  }
  return matches
}

/**
 * Exact O(M + N + D^2) intersection of all shortest edit scripts via upper/lower envelope
 * backtracking over Myers frontiers (every mandatory match lies in both P_max and P_min).
 */
function computeMandatoryMatchesByMyersSandwich(
  oldLines: readonly string[],
  newLines: readonly string[],
  exactD: number
): Int32Array {
  const oldLen = oldLines.length
  const newLen = newLines.length
  let x0 = 0
  while (x0 < oldLen && x0 < newLen && oldLines[x0] === newLines[x0]) {
    x0 += 1
  }
  const trace: Int32Array[] = [Int32Array.of(x0)]
  outer: for (let d = 1; d <= exactD; d += 1) {
    const prev = trace[d - 1]
    const next = new Int32Array(d + 1).fill(-1)
    trace.push(next)
    for (let idx = 0; idx <= d; idx += 1) {
      const k = 2 * idx - d
      const down = idx < d ? prev[idx] : -1
      const right = idx > 0 ? prev[idx - 1] : -1
      const candDown = down >= 0 && down - k <= newLen ? down : -1
      const candRight = right >= 0 && right < oldLen && right + 1 - k <= newLen ? right + 1 : -1
      let x = Math.max(candDown, candRight)
      if (x < 0) {
        continue
      }
      let y = x - k
      while (x < oldLen && y < newLen && oldLines[x] === newLines[y]) {
        x += 1
        y += 1
      }
      next[idx] = x
      if (x === oldLen && y === newLen) {
        break outer
      }
    }
  }
  const pMax = backtrackExtremeShortestPath(oldLines, newLines, trace, exactD, true)
  const pMin = backtrackExtremeShortestPath(oldLines, newLines, trace, exactD, false)
  for (let i = 0; i < oldLen; i += 1) {
    if (pMax[i] !== pMin[i]) {
      pMax[i] = -1
    }
  }
  return pMax
}

function solveMandatorySubset(
  oldLines: readonly string[],
  newLines: readonly string[],
  keepOld: (line: string, index: number) => boolean,
  keepNew: (line: string, index: number) => boolean
): Int32Array | null {
  const oldSub = extractMatchingLines(oldLines, keepOld)
  const newSub = extractMatchingLines(newLines, keepNew)
  const fullMatches = new Int32Array(oldLines.length).fill(-1)
  if (oldSub.subset.length === 0 || newSub.subset.length === 0) {
    return fullMatches
  }
  const changes = diffArrays(oldSub.subset, newSub.subset, {
    maxEditLength: MAX_EXACT_SHARED_EDIT_DISTANCE
  })
  if (!changes) {
    return null
  }
  let editDistance = 0
  for (const change of changes) {
    if (change.added || change.removed) {
      editDistance += change.count
    }
  }
  const subMatches =
    editDistance === 0
      ? null
      : computeMandatoryMatchesByMyersSandwich(oldSub.subset, newSub.subset, editDistance)
  for (let si = 0; si < oldSub.subset.length; si += 1) {
    const sj = subMatches ? subMatches[si] : si
    if (sj !== -1) {
      fullMatches[oldSub.indices[si]] = newSub.indices[sj]
    }
  }
  return fullMatches
}

function markPotentiallyDiscardedLines(
  lines: readonly string[],
  otherCounts: ReadonlyMap<string, number>
): { keep: Uint8Array; hasDiscardedProvisional: boolean } {
  const keep = new Uint8Array(lines.length)
  let hasDiscardedProvisional = false
  for (let i = 0; i < lines.length;) {
    const count = otherCounts.get(lines[i]) ?? 0
    if (count > 0 && count <= HIGH_FREQUENCY_LINE_THRESHOLD) {
      keep[i] = 1
      i += 1
      continue
    }
    let j = i
    let hasZero = false
    let hasProvisional = false
    while (j < lines.length) {
      const nextCount = otherCounts.get(lines[j]) ?? 0
      if (nextCount > 0 && nextCount <= HIGH_FREQUENCY_LINE_THRESHOLD) {
        break
      }
      hasZero = hasZero || nextCount === 0
      hasProvisional = hasProvisional || nextCount > HIGH_FREQUENCY_LINE_THRESHOLD
      j += 1
    }
    if (!hasZero) {
      keep.fill(1, i, j)
    } else if (hasProvisional) {
      hasDiscardedProvisional = true
    }
    i = j
  }
  return { keep, hasDiscardedProvisional }
}

function compactExpandMatches(
  oldLines: readonly string[],
  newLines: readonly string[],
  cleanedMatches: Int32Array
): Int32Array {
  const expanded = new Int32Array(cleanedMatches)
  const expandGap = (prevOld: number, prevNew: number, nextOld: number, nextNew: number): void => {
    let i1 = prevOld + 1
    let j1 = prevNew + 1
    let i2 = nextOld - 1
    let j2 = nextNew - 1
    while (i1 <= i2 && j1 <= j2 && oldLines[i1] === newLines[j1]) {
      expanded[i1] = j1
      i1 += 1
      j1 += 1
    }
    while (i2 >= i1 && j2 >= j1 && oldLines[i2] === newLines[j2]) {
      expanded[i2] = j2
      i2 -= 1
      j2 -= 1
    }
  }
  let prevOld = -1
  let prevNew = -1
  for (let i = 0; i < oldLines.length; i += 1) {
    if (cleanedMatches[i] !== -1) {
      expandGap(prevOld, prevNew, i, cleanedMatches[i])
      prevOld = i
      prevNew = cleanedMatches[i]
    }
  }
  expandGap(prevOld, prevNew, oldLines.length, newLines.length)
  return expanded
}

function buildHunksFromMandatoryMatches(
  oldLen: number,
  newLen: number,
  mandatory: Int32Array
): InlineChatLineDiffHunk[] {
  const hunks: InlineChatLineDiffHunk[] = []
  let prevOld = 0
  let prevNew = 0
  const pushGap = (oldCount: number, newCount: number): void => {
    if (oldCount > 0 || newCount > 0) {
      hunks.push({
        oldStart: oldCount === 0 ? prevOld : prevOld + 1,
        oldCount,
        newStart: newCount === 0 ? prevNew : prevNew + 1,
        newCount
      })
    }
  }
  for (let i = 0; i < oldLen; i += 1) {
    if (mandatory[i] === -1) {
      continue
    }
    const curOld = i + 1
    const curNew = mandatory[i] + 1
    pushGap(curOld - prevOld - 1, curNew - prevNew - 1)
    prevOld = curOld
    prevNew = curNew
  }
  pushGap(oldLen - prevOld, newLen - prevNew)
  return hunks
}

export function computeConservativeLineDiffHunksFromLines(
  oldLines: readonly string[],
  newLines: readonly string[]
): InlineChatLineDiffHunk[] {
  const oldLen = oldLines.length
  const newLen = newLines.length
  if (oldLen === 0) {
    return newLen === 0 ? [] : [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: newLen }]
  }
  if (newLen === 0) {
    return [{ oldStart: 1, oldCount: oldLen, newStart: 0, newCount: 0 }]
  }
  const wholeFile = (): InlineChatLineDiffHunk[] => [
    { oldStart: 1, oldCount: oldLen, newStart: 1, newCount: newLen }
  ]
  const oldCounts = countLineOccurrences(oldLines)
  const newCounts = countLineOccurrences(newLines)
  const mandatory = solveMandatorySubset(
    oldLines,
    newLines,
    (line) => newCounts.has(line),
    (line) => oldCounts.has(line)
  )
  if (!mandatory) {
    return wholeFile()
  }
  const cleanOld = markPotentiallyDiscardedLines(oldLines, newCounts)
  const cleanNew = markPotentiallyDiscardedLines(newLines, oldCounts)
  if (cleanOld.hasDiscardedProvisional || cleanNew.hasDiscardedProvisional) {
    const cleaned = solveMandatorySubset(
      oldLines,
      newLines,
      (_line, index) => cleanOld.keep[index] === 1,
      (_line, index) => cleanNew.keep[index] === 1
    )
    if (!cleaned) {
      return wholeFile()
    }
    const expanded = compactExpandMatches(oldLines, newLines, cleaned)
    for (let i = 0; i < oldLen; i += 1) {
      if (mandatory[i] !== expanded[i]) {
        mandatory[i] = -1
      }
    }
  }
  return buildHunksFromMandatoryMatches(oldLen, newLen, mandatory)
}
