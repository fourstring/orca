type CompactGap = {
  prevOld: number
  prevNew: number
  nextOld: number
  nextNew: number
  hasKeptOld: boolean
  hasKeptNew: boolean
  oldSet: Set<string> | null
  newSet: Set<string> | null
  prevGap: CompactGap | null
  nextGap: CompactGap | null
}

function gapHasKeptLine(kept: Uint8Array, start: number, end: number): boolean {
  for (let k = start; k < end; k += 1) {
    if (kept[k] === 1) {
      return true
    }
  }
  return false
}

function isCompoundGap(gap: CompactGap): boolean {
  return (
    gap.prevOld + 1 < gap.nextOld &&
    gap.prevNew + 1 < gap.nextNew &&
    gap.hasKeptOld &&
    gap.hasKeptNew
  )
}

function ensureGapSets(
  gap: CompactGap,
  oldLines: readonly string[],
  newLines: readonly string[]
): { oldSet: Set<string>; newSet: Set<string> } {
  let { oldSet, newSet } = gap
  if (!oldSet) {
    oldSet = new Set<string>()
    for (let k = gap.prevOld + 1; k < gap.nextOld; k += 1) {
      oldSet.add(oldLines[k])
    }
    gap.oldSet = oldSet
  }
  if (!newSet) {
    newSet = new Set<string>()
    for (let k = gap.prevNew + 1; k < gap.nextNew; k += 1) {
      newSet.add(newLines[k])
    }
    gap.newSet = newSet
  }
  return { oldSet, newSet }
}

function mergeLineSets(
  a: Set<string> | null,
  aStart: number,
  aEnd: number,
  b: Set<string> | null,
  bStart: number,
  bEnd: number,
  lines: readonly string[]
): Set<string> | null {
  if (!a && !b) {
    return null
  }
  if (a && b) {
    const [larger, smaller] = a.size >= b.size ? [a, b] : [b, a]
    for (const value of smaller) {
      larger.add(value)
    }
    return larger
  }
  if (a) {
    for (let k = bStart; k < bEnd; k += 1) {
      a.add(lines[k])
    }
    return a
  }
  if (b) {
    for (let k = aStart; k < aEnd; k += 1) {
      b.add(lines[k])
    }
    return b
  }
  return null
}

function canExpandBoundary(
  gap: CompactGap,
  oldLines: readonly string[],
  newLines: readonly string[],
  side: 'left' | 'right'
): boolean {
  if (side === 'left' ? gap.prevOld < 0 : gap.nextOld >= oldLines.length) {
    return false
  }
  const candOld = side === 'left' ? gap.prevOld : gap.nextOld
  const candNew = side === 'left' ? gap.prevNew : gap.nextNew
  if (isCompoundGap(gap)) {
    const { oldSet, newSet } = ensureGapSets(gap, oldLines, newLines)
    return oldSet.has(oldLines[candOld]) || newSet.has(newLines[candNew])
  }
  const hasOld = gap.prevOld + 1 < gap.nextOld
  const hasNew = gap.prevNew + 1 < gap.nextNew
  const edgeOld = side === 'left' ? gap.nextOld - 1 : gap.prevOld + 1
  const edgeNew = side === 'left' ? gap.nextNew - 1 : gap.prevNew + 1
  return (
    (hasOld && oldLines[candOld] === oldLines[edgeOld]) ||
    (hasNew && newLines[candNew] === newLines[edgeNew])
  )
}

function absorbGapBoundary(
  gap: CompactGap,
  side: 'left' | 'right',
  oldLines: readonly string[],
  newLines: readonly string[],
  mandatory: Int32Array,
  keptOld: Uint8Array,
  keptNew: Uint8Array
): void {
  const o = side === 'left' ? gap.prevOld : gap.nextOld
  const n = side === 'left' ? gap.prevNew : gap.nextNew
  mandatory[o] = -1
  gap.hasKeptOld = gap.hasKeptOld || keptOld[o] === 1
  gap.hasKeptNew = gap.hasKeptNew || keptNew[n] === 1
  gap.oldSet?.add(oldLines[o])
  gap.newSet?.add(newLines[n])
  if (side === 'left') {
    const left = gap.prevGap
    if (left && left.nextOld === o) {
      gap.oldSet = mergeLineSets(
        gap.oldSet,
        o,
        gap.nextOld,
        left.oldSet,
        left.prevOld + 1,
        left.nextOld,
        oldLines
      )
      gap.newSet = mergeLineSets(
        gap.newSet,
        n,
        gap.nextNew,
        left.newSet,
        left.prevNew + 1,
        left.nextNew,
        newLines
      )
      gap.prevOld = left.prevOld
      gap.prevNew = left.prevNew
      gap.hasKeptOld = gap.hasKeptOld || left.hasKeptOld
      gap.hasKeptNew = gap.hasKeptNew || left.hasKeptNew
      gap.prevGap = left.prevGap
      if (left.prevGap) {
        left.prevGap.nextGap = gap
      }
      return
    }
    gap.prevOld = o - 1
    gap.prevNew = n - 1
    return
  }
  const right = gap.nextGap
  if (right && right.prevOld === o) {
    gap.oldSet = mergeLineSets(
      gap.oldSet,
      gap.prevOld + 1,
      o + 1,
      right.oldSet,
      right.prevOld + 1,
      right.nextOld,
      oldLines
    )
    gap.newSet = mergeLineSets(
      gap.newSet,
      gap.prevNew + 1,
      n + 1,
      right.newSet,
      right.prevNew + 1,
      right.nextNew,
      newLines
    )
    gap.nextOld = right.nextOld
    gap.nextNew = right.nextNew
    gap.hasKeptOld = gap.hasKeptOld || right.hasKeptOld
    gap.hasKeptNew = gap.hasKeptNew || right.hasKeptNew
    gap.nextGap = right.nextGap
    if (right.nextGap) {
      right.nextGap.prevGap = gap
    }
    return
  }
  gap.nextOld = o + 1
  gap.nextNew = n + 1
}

/**
 * Linear-time fixpoint unanchoring matched lines bordering hunk gaps that Git's
 * `xdl_change_compact` could slide across. Falls back conservatively if `deadlineMs` expires.
 */
export function backOffCompactBoundaries(
  oldLines: readonly string[],
  newLines: readonly string[],
  mandatory: Int32Array,
  keptOld: Uint8Array,
  keptNew: Uint8Array,
  deadlineMs: number
): void {
  const oldLen = oldLines.length
  const newLen = newLines.length
  let head: CompactGap | null = null
  let tail: CompactGap | null = null
  let prevOld = -1
  let prevNew = -1
  for (let i = 0; i <= oldLen; i += 1) {
    while (i < oldLen && mandatory[i] === -1) {
      i += 1
    }
    const nextOld = i
    const nextNew = i < oldLen ? mandatory[i] : newLen
    if (prevOld + 1 < nextOld || prevNew + 1 < nextNew) {
      const gap: CompactGap = {
        prevOld,
        prevNew,
        nextOld,
        nextNew,
        hasKeptOld: gapHasKeptLine(keptOld, prevOld + 1, nextOld),
        hasKeptNew: gapHasKeptLine(keptNew, prevNew + 1, nextNew),
        oldSet: null,
        newSet: null,
        prevGap: tail,
        nextGap: null
      }
      if (tail) {
        tail.nextGap = gap
      } else {
        head = gap
      }
      tail = gap
    }
    prevOld = nextOld
    prevNew = nextNew
  }

  let steps = 0
  for (let gap = head; gap !== null; gap = gap.nextGap) {
    let expanded = true
    while (expanded) {
      expanded = false
      while (canExpandBoundary(gap, oldLines, newLines, 'left')) {
        steps += 1
        if ((steps & 255) === 0 && Date.now() > deadlineMs) {
          mandatory.fill(-1)
          return
        }
        absorbGapBoundary(gap, 'left', oldLines, newLines, mandatory, keptOld, keptNew)
        expanded = true
      }
      while (canExpandBoundary(gap, oldLines, newLines, 'right')) {
        steps += 1
        if ((steps & 255) === 0 && Date.now() > deadlineMs) {
          mandatory.fill(-1)
          return
        }
        absorbGapBoundary(gap, 'right', oldLines, newLines, mandatory, keptOld, keptNew)
        expanded = true
      }
    }
  }
}
