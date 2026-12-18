import { backOffCompactBoundaries } from './git-hunk-compact-backoff'
import {
  countTargetLinesInFullFile,
  extractAllSharedCoreSide,
  xdlCleanupCoreSide
} from './git-hunk-xdl-cleanup'
import type { InlineChatLineDiffHunk } from './inline-chat-types'

/**
 * Cap core edit distance safely below Git xdiff's XDL_MAX_COST_MIN (256 half-distance)
 * heuristic cutoff so JS never anchors lines that Git's non-minimal Myers fallback might drop.
 */
const MAX_EXACT_CORE_EDIT_DISTANCE = 250

/** Matches `blame-line-mapping.ts` so pathological diffs never stall the renderer UI thread. */
const DEFAULT_DIFF_TIMEOUT_MS = 50

export type ConservativeLineDiffOptions = {
  timeoutMs?: number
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
 * Single-pass O(M + N + D^2) Myers sandwich: discovers the minimal edit distance while recording
 * frontiers and intersects the unique upper (P_max) and lower (P_min) shortest paths.
 */
function computeMandatoryMatchesByMyersSandwich(
  oldLines: readonly string[],
  newLines: readonly string[],
  maxEditDistance: number,
  deadlineMs: number
): Int32Array | null {
  const oldLen = oldLines.length
  const newLen = newLines.length
  let x0 = 0
  while (x0 < oldLen && x0 < newLen && oldLines[x0] === newLines[x0]) {
    x0 += 1
  }
  if (x0 === oldLen && x0 === newLen) {
    const identity = new Int32Array(oldLen)
    for (let i = 0; i < oldLen; i += 1) {
      identity[i] = i
    }
    return identity
  }
  const trace: Int32Array[] = [Int32Array.of(x0)]
  const maxD = Math.min(maxEditDistance, oldLen + newLen)
  let finalD = -1
  outer: for (let d = 1; d <= maxD; d += 1) {
    if (Date.now() > deadlineMs) {
      return null
    }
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
        finalD = d
        break outer
      }
    }
  }
  if (finalD < 0) {
    return null
  }
  const pMax = backtrackExtremeShortestPath(oldLines, newLines, trace, finalD, true)
  const pMin = backtrackExtremeShortestPath(oldLines, newLines, trace, finalD, false)
  for (let i = 0; i < oldLen; i += 1) {
    if (pMax[i] !== pMin[i]) {
      pMax[i] = -1
    }
  }
  return pMax
}

function solveMappedCoreSubset(
  oldLen: number,
  oldSub: { subset: string[]; indices: number[] },
  newSub: { subset: string[]; indices: number[] },
  deadlineMs: number
): Int32Array | null {
  const mapped = new Int32Array(oldLen).fill(-1)
  if (oldSub.subset.length === 0 || newSub.subset.length === 0) {
    return mapped
  }
  const subMatches = computeMandatoryMatchesByMyersSandwich(
    oldSub.subset,
    newSub.subset,
    MAX_EXACT_CORE_EDIT_DISTANCE,
    deadlineMs
  )
  if (!subMatches) {
    return null
  }
  for (let si = 0; si < oldSub.subset.length; si += 1) {
    const sj = subMatches[si]
    if (sj !== -1) {
      mapped[oldSub.indices[si]] = newSub.indices[sj]
    }
  }
  return mapped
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
  newLines: readonly string[],
  options?: ConservativeLineDiffOptions
): InlineChatLineDiffHunk[] {
  const oldLen = oldLines.length
  const newLen = newLines.length
  if (oldLen === 0) {
    return newLen === 0 ? [] : [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: newLen }]
  }
  if (newLen === 0) {
    return [{ oldStart: 1, oldCount: oldLen, newStart: 0, newCount: 0 }]
  }

  // Exact `xdl_trim_ends` order: common prefix first, then non-overlapping common suffix.
  let prefix = 0
  while (prefix < oldLen && prefix < newLen && oldLines[prefix] === newLines[prefix]) {
    prefix += 1
  }
  let suffix = 0
  while (
    prefix + suffix < oldLen &&
    prefix + suffix < newLen &&
    oldLines[oldLen - 1 - suffix] === newLines[newLen - 1 - suffix]
  ) {
    suffix += 1
  }
  if (prefix + suffix === oldLen && prefix + suffix === newLen) {
    return []
  }

  const mandatory = new Int32Array(oldLen).fill(-1)
  const keptOld = new Uint8Array(oldLen)
  const keptNew = new Uint8Array(newLen)
  for (let i = 0; i < prefix; i += 1) {
    mandatory[i] = i
    keptOld[i] = 1
    keptNew[i] = 1
  }
  for (let s = 0; s < suffix; s += 1) {
    mandatory[oldLen - 1 - s] = newLen - 1 - s
    keptOld[oldLen - 1 - s] = 1
    keptNew[newLen - 1 - s] = 1
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_DIFF_TIMEOUT_MS
  const deadlineMs = timeoutMs <= 0 ? 0 : Date.now() + timeoutMs
  const dend1 = oldLen - 1 - suffix
  const dend2 = newLen - 1 - suffix
  if (prefix <= dend1 && prefix <= dend2) {
    const newCountsForOldCore = countTargetLinesInFullFile(newLines, oldLines, prefix, dend1)
    const oldCountsForNewCore = countTargetLinesInFullFile(oldLines, newLines, prefix, dend2)
    const cleanOld = xdlCleanupCoreSide(oldLines, prefix, dend1, newCountsForOldCore)
    const cleanNew = xdlCleanupCoreSide(newLines, prefix, dend2, oldCountsForNewCore)
    for (const idx of cleanOld.indices) {
      keptOld[idx] = 1
    }
    for (const idx of cleanNew.indices) {
      keptNew[idx] = 1
    }
    const cleanedCore = solveMappedCoreSubset(oldLen, cleanOld, cleanNew, deadlineMs)
    if (cleanedCore) {
      // Intersect with all-shared Myers when provisional lines were discarded so anchors remain
      // sound even if Git keeps those lines (e.g. under `--minimal` or boundary tie shifts).
      if (cleanOld.hasDiscardedProvisional || cleanNew.hasDiscardedProvisional) {
        const sharedCore = solveMappedCoreSubset(
          oldLen,
          extractAllSharedCoreSide(oldLines, prefix, dend1, newCountsForOldCore),
          extractAllSharedCoreSide(newLines, prefix, dend2, oldCountsForNewCore),
          deadlineMs
        )
        if (sharedCore) {
          for (let i = prefix; i <= dend1; i += 1) {
            if (cleanedCore[i] !== -1 && cleanedCore[i] === sharedCore[i]) {
              mandatory[i] = cleanedCore[i]
            }
          }
        }
      } else {
        for (let i = prefix; i <= dend1; i += 1) {
          mandatory[i] = cleanedCore[i]
        }
      }
    }
  }

  backOffCompactBoundaries(oldLines, newLines, mandatory, keptOld, keptNew, deadlineMs)
  return buildHunksFromMandatoryMatches(oldLen, newLen, mandatory)
}
