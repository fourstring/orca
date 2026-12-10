/** Exact constants from Git's xdiff/xprepare.c (LibXDiff). */
const XDL_MAX_EQLIMIT = 1024
const XDL_SIMSCAN_WINDOW = 100
const XDL_KPDIS_RUN = 4

export type XdlCleanupCoreResult = {
  subset: string[]
  indices: number[]
  hasDiscardedProvisional: boolean
}

/** Exact port of Git's `xdl_bogosqrt` from xdiff/xutils.c. */
export function xdlBogosqrt(n: number): number {
  let result = 1
  let value = n
  while (value > 0) {
    value >>= 2
    result <<= 1
  }
  return result
}

/**
 * Count occurrences in `fullLines` only for lines appearing in `targetLines[dstart..dend]`,
 * matching Git's full-file `rcrec->len1`/`len2` without hashing untouched prefix/suffix lines.
 */
export function countTargetLinesInFullFile(
  fullLines: readonly string[],
  targetLines: readonly string[],
  dstart: number,
  dend: number
): Map<string, number> {
  const counts = new Map<string, number>()
  for (let i = dstart; i <= dend; i += 1) {
    if (!counts.has(targetLines[i])) {
      counts.set(targetLines[i], 0)
    }
  }
  if (counts.size === 0) {
    return counts
  }
  for (const line of fullLines) {
    const existing = counts.get(line)
    if (existing !== undefined) {
      counts.set(line, existing + 1)
    }
  }
  return counts
}

/**
 * Exact port of Git's `xdl_clean_mmatch` from xdiff/xprepare.c: returns true when provisional
 * high-frequency line `index` is surrounded by dense zero-count lines and should be discarded.
 */
function xdlCleanMmatch(dis: Uint8Array, index: number, start: number, end: number): boolean {
  const scanStart = index - start > XDL_SIMSCAN_WINDOW ? index - XDL_SIMSCAN_WINDOW : start
  const scanEnd = end - index > XDL_SIMSCAN_WINDOW ? index + XDL_SIMSCAN_WINDOW : end
  let rdis0 = 0
  let rpdis0 = 1
  for (let r = 1; index - r >= scanStart; r += 1) {
    const cls = dis[index - r]
    if (cls === 0) {
      rdis0 += 1
    } else if (cls === 2) {
      rpdis0 += 1
    } else {
      break
    }
  }
  if (rdis0 === 0) {
    return false
  }
  let rdis1 = 0
  let rpdis1 = 1
  for (let r = 1; index + r <= scanEnd; r += 1) {
    const cls = dis[index + r]
    if (cls === 0) {
      rdis1 += 1
    } else if (cls === 2) {
      rpdis1 += 1
    } else {
      break
    }
  }
  if (rdis1 === 0) {
    return false
  }
  const rdis = rdis0 + rdis1
  const rpdis = rpdis0 + rpdis1
  return rpdis * XDL_KPDIS_RUN < rpdis + rdis
}

/**
 * Exact port of Git's `xdl_cleanup_records` classification and filtering on `[dstart..dend]`,
 * using the full file length `lines.length` for `mlim` and full-file counts from the other side.
 */
export function xdlCleanupCoreSide(
  lines: readonly string[],
  dstart: number,
  dend: number,
  otherCounts: ReadonlyMap<string, number>
): XdlCleanupCoreResult {
  const mlim = Math.min(xdlBogosqrt(lines.length), XDL_MAX_EQLIMIT)
  const coreLen = dend - dstart + 1
  const dis = new Uint8Array(coreLen)
  for (let offset = 0; offset < coreLen; offset += 1) {
    const nm = otherCounts.get(lines[dstart + offset]) ?? 0
    dis[offset] = nm === 0 ? 0 : nm >= mlim ? 2 : 1
  }
  const subset: string[] = []
  const indices: number[] = []
  let hasDiscardedProvisional = false
  for (let offset = 0; offset < coreLen; offset += 1) {
    const cls = dis[offset]
    if (cls === 1) {
      subset.push(lines[dstart + offset])
      indices.push(dstart + offset)
    } else if (cls === 2) {
      if (xdlCleanMmatch(dis, offset, 0, coreLen - 1)) {
        hasDiscardedProvisional = true
      } else {
        subset.push(lines[dstart + offset])
        indices.push(dstart + offset)
      }
    }
  }
  return { subset, indices, hasDiscardedProvisional }
}

export function extractAllSharedCoreSide(
  lines: readonly string[],
  dstart: number,
  dend: number,
  otherCounts: ReadonlyMap<string, number>
): { subset: string[]; indices: number[] } {
  const subset: string[] = []
  const indices: number[] = []
  for (let i = dstart; i <= dend; i += 1) {
    if ((otherCounts.get(lines[i]) ?? 0) > 0) {
      subset.push(lines[i])
      indices.push(i)
    }
  }
  return { subset, indices }
}

function gapHasKeptLine(kept: Uint8Array, start: number, end: number): boolean {
  for (let k = start; k <= end; k += 1) {
    if (kept[k] === 1) {
      return true
    }
  }
  return false
}

/**
 * Unanchor matched lines immediately bordering a hunk gap when Git's `xdl_change_compact` could
 * slide the gap across them. Atomic gaps (where Git cannot split the gap internally) only slide
 * on matching endpoints; compound gaps conservatively back off across any line in the gap.
 */
export function backOffCompactBoundaries(
  oldLines: readonly string[],
  newLines: readonly string[],
  mandatory: Int32Array,
  keptOld: Uint8Array,
  keptNew: Uint8Array
): void {
  const oldLen = oldLines.length
  const newLen = newLines.length
  let changed = true
  while (changed) {
    changed = false
    let prevOld = -1
    let prevNew = -1
    let i = 0
    while (i <= oldLen) {
      while (i < oldLen && mandatory[i] === -1) {
        i += 1
      }
      const nextOld = i
      const nextNew = i < oldLen ? mandatory[i] : newLen
      const gOldStart = prevOld + 1
      const gOldEnd = nextOld - 1
      const gNewStart = prevNew + 1
      const gNewEnd = nextNew - 1
      const hasOld = gOldStart <= gOldEnd
      const hasNew = gNewStart <= gNewEnd
      if (hasOld || hasNew) {
        const isCompound =
          hasOld &&
          hasNew &&
          gapHasKeptLine(keptOld, gOldStart, gOldEnd) &&
          gapHasKeptLine(keptNew, gNewStart, gNewEnd)
        if (isCompound) {
          const oldSet = new Set<string>()
          for (let k = gOldStart; k <= gOldEnd; k += 1) {
            oldSet.add(oldLines[k])
          }
          const newSet = new Set<string>()
          for (let k = gNewStart; k <= gNewEnd; k += 1) {
            newSet.add(newLines[k])
          }
          if (prevOld >= 0 && (oldSet.has(oldLines[prevOld]) || newSet.has(newLines[prevNew]))) {
            mandatory[prevOld] = -1
            changed = true
          }
          if (
            nextOld < oldLen &&
            (oldSet.has(oldLines[nextOld]) || newSet.has(newLines[nextNew]))
          ) {
            mandatory[nextOld] = -1
            changed = true
          }
        } else {
          if (
            prevOld >= 0 &&
            ((hasOld && oldLines[prevOld] === oldLines[gOldEnd]) ||
              (hasNew && newLines[prevNew] === newLines[gNewEnd]))
          ) {
            mandatory[prevOld] = -1
            changed = true
          }
          if (
            nextOld < oldLen &&
            ((hasOld && oldLines[nextOld] === oldLines[gOldStart]) ||
              (hasNew && newLines[nextNew] === newLines[gNewStart]))
          ) {
            mandatory[nextOld] = -1
            changed = true
          }
        }
      }
      prevOld = nextOld
      prevNew = nextNew
      i += 1
    }
  }
}
