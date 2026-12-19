import type * as Monaco from 'monaco-editor'

export type DiffLineChangesProvider = () => readonly Monaco.editor.ILineChange[] | null

export type DiffLineContentReaders = {
  getSourceLineContent?: (lineNumber: number) => string | null
  getTargetLineContent?: (lineNumber: number) => string | null
}

export type DiffEndpointAffinity = 'right' | 'left'

function compareLineCol(aLine: number, aCol: number, bLine: number, bCol: number): number {
  return aLine !== bLine ? aLine - bLine : aCol - bCol
}

function leadingWhitespaceCount(line: string): number {
  let idx = 0
  while (idx < line.length && (line[idx] === ' ' || line[idx] === '\t')) {
    idx += 1
  }
  return idx
}

function adjustColumnAcrossTrimmedLine(
  sourceCol: number,
  sourceLine: string | null | undefined,
  targetLine: string | null | undefined
): number | null {
  if (sourceLine == null || targetLine == null) {
    return sourceCol
  }
  if (sourceLine === targetLine) {
    return Math.min(sourceCol, targetLine.length + 1)
  }
  const sourceLead = leadingWhitespaceCount(sourceLine)
  const targetLead = leadingWhitespaceCount(targetLine)
  const sourceTrimmed = sourceLine.slice(sourceLead).trimEnd()
  const targetTrimmed = targetLine.slice(targetLead).trimEnd()
  if (sourceTrimmed !== targetTrimmed) {
    return null
  }
  if (sourceCol <= sourceLead) {
    return Math.max(1, Math.min(sourceCol, targetLead + 1))
  }
  const offsetInTrimmed = sourceCol - 1 - sourceLead
  if (offsetInTrimmed <= targetTrimmed.length) {
    return targetLead + 1 + offsetInTrimmed
  }
  return Math.min(targetLine.length + 1, targetLead + 1 + targetTrimmed.length)
}

function projectUnchangedLineWithReaders(
  sourceLineNumber: number,
  sourceColumn: number,
  targetLineNumber: number,
  readers?: DiffLineContentReaders
): Monaco.IPosition | null {
  const adjustedCol = adjustColumnAcrossTrimmedLine(
    sourceColumn,
    readers?.getSourceLineContent?.(sourceLineNumber),
    readers?.getTargetLineContent?.(targetLineNumber)
  )
  return adjustedCol === null ? null : { lineNumber: targetLineNumber, column: adjustedCol }
}

function projectUnchangedGap(
  pos: Monaco.IPosition,
  origStartLine: number,
  origStartCol: number,
  modStartLine: number,
  modStartCol: number,
  nextChangeOnSameLine: Monaco.editor.ICharChange | null,
  readers?: DiffLineContentReaders
): Monaco.IPosition | null {
  if (pos.lineNumber === origStartLine) {
    if (origStartCol === 1 && modStartCol === 1) {
      if (nextChangeOnSameLine) {
        const shifted =
          nextChangeOnSameLine.modifiedStartColumn -
          (nextChangeOnSameLine.originalStartColumn - pos.column)
        return { lineNumber: modStartLine, column: Math.max(1, shifted) }
      }
      return projectUnchangedLineWithReaders(pos.lineNumber, pos.column, modStartLine, readers)
    }
    return {
      lineNumber: modStartLine,
      column: Math.max(1, modStartCol + (pos.column - origStartCol))
    }
  }
  const targetLine = modStartLine + (pos.lineNumber - origStartLine)
  if (nextChangeOnSameLine) {
    const shifted =
      nextChangeOnSameLine.modifiedStartColumn -
      (nextChangeOnSameLine.originalStartColumn - pos.column)
    return { lineNumber: targetLine, column: Math.max(1, shifted) }
  }
  return projectUnchangedLineWithReaders(pos.lineNumber, pos.column, targetLine, readers)
}

function mapInsideModificationHunk(
  pos: Monaco.IPosition,
  hunk: Monaco.editor.ILineChange,
  affinity: DiffEndpointAffinity,
  readers?: DiffLineContentReaders
): Monaco.IPosition | null {
  const charChanges = hunk.charChanges
  if (!charChanges || charChanges.length === 0) {
    const lineOffset = pos.lineNumber - hunk.originalStartLineNumber
    const modCount = hunk.modifiedEndLineNumber - hunk.modifiedStartLineNumber + 1
    if (lineOffset >= modCount) {
      return null
    }
    return projectUnchangedLineWithReaders(
      pos.lineNumber,
      pos.column,
      hunk.modifiedStartLineNumber + lineOffset,
      readers
    )
  }

  let origLine = hunk.originalStartLineNumber
  let origCol = 1
  let modLine = hunk.modifiedStartLineNumber
  let modCol = 1

  for (const cc of charChanges) {
    const cmpStart = compareLineCol(
      pos.lineNumber,
      pos.column,
      cc.originalStartLineNumber,
      cc.originalStartColumn
    )
    const cmpEnd = compareLineCol(
      pos.lineNumber,
      pos.column,
      cc.originalEndLineNumber,
      cc.originalEndColumn
    )
    const origEmpty =
      cc.originalStartLineNumber === cc.originalEndLineNumber &&
      cc.originalStartColumn === cc.originalEndColumn
    const modEmpty =
      cc.modifiedStartLineNumber === cc.modifiedEndLineNumber &&
      cc.modifiedStartColumn === cc.modifiedEndColumn

    if (cmpStart < 0 || (cmpStart === 0 && affinity === 'left' && (origEmpty || modEmpty))) {
      const sameLineAnchor =
        cc.originalStartLineNumber === pos.lineNumber &&
        cc.modifiedStartLineNumber === modLine + (pos.lineNumber - origLine)
          ? cc
          : null
      return projectUnchangedGap(pos, origLine, origCol, modLine, modCol, sameLineAnchor, readers)
    }

    if (cmpEnd < 0) {
      if (modEmpty) {
        return null
      }
      const lineOffset = pos.lineNumber - cc.originalStartLineNumber
      if (lineOffset > cc.modifiedEndLineNumber - cc.modifiedStartLineNumber) {
        return null
      }
      const targetLine = cc.modifiedStartLineNumber + lineOffset
      const rawCol =
        lineOffset === 0
          ? cc.modifiedStartColumn + Math.max(0, pos.column - cc.originalStartColumn)
          : pos.column
      const clampedCol =
        targetLine === cc.modifiedEndLineNumber ? Math.min(cc.modifiedEndColumn, rawCol) : rawCol
      return { lineNumber: targetLine, column: Math.max(1, clampedCol) }
    }

    origLine = cc.originalEndLineNumber
    origCol = cc.originalEndColumn
    modLine = cc.modifiedEndLineNumber
    modCol = cc.modifiedEndColumn
  }

  const mapped = projectUnchangedGap(pos, origLine, origCol, modLine, modCol, null, readers)
  return mapped && mapped.lineNumber <= hunk.modifiedEndLineNumber ? mapped : null
}

function mapPositionInternal(
  pos: Monaco.IPosition,
  lineChanges: readonly Monaco.editor.ILineChange[],
  affinity: DiffEndpointAffinity,
  readers?: DiffLineContentReaders
): Monaco.IPosition | null {
  if (pos.lineNumber < 1 || pos.column < 1) {
    return null
  }
  let lineDelta = 0
  for (const hunk of lineChanges) {
    const isPureInsertion = hunk.originalEndLineNumber === 0
    const isPureDeletion = hunk.modifiedEndLineNumber === 0
    const origCount = isPureInsertion
      ? 0
      : hunk.originalEndLineNumber - hunk.originalStartLineNumber + 1
    const modCount = isPureDeletion
      ? 0
      : hunk.modifiedEndLineNumber - hunk.modifiedStartLineNumber + 1

    if (isPureInsertion) {
      if (pos.lineNumber <= hunk.originalStartLineNumber) {
        return projectUnchangedLineWithReaders(
          pos.lineNumber,
          pos.column,
          pos.lineNumber + lineDelta,
          readers
        )
      }
      lineDelta += modCount
      continue
    }

    if (pos.lineNumber < hunk.originalStartLineNumber) {
      return projectUnchangedLineWithReaders(
        pos.lineNumber,
        pos.column,
        pos.lineNumber + lineDelta,
        readers
      )
    }

    if (pos.lineNumber <= hunk.originalEndLineNumber) {
      return isPureDeletion ? null : mapInsideModificationHunk(pos, hunk, affinity, readers)
    }

    lineDelta += modCount - origCount
  }

  const targetLine = pos.lineNumber + lineDelta
  return targetLine >= 1
    ? projectUnchangedLineWithReaders(pos.lineNumber, pos.column, targetLine, readers)
    : null
}

export function invertLineChanges(
  lineChanges: readonly Monaco.editor.ILineChange[]
): Monaco.editor.ILineChange[] {
  return lineChanges.map((hunk) => ({
    originalStartLineNumber: hunk.modifiedStartLineNumber,
    originalEndLineNumber: hunk.modifiedEndLineNumber,
    modifiedStartLineNumber: hunk.originalStartLineNumber,
    modifiedEndLineNumber: hunk.originalEndLineNumber,
    charChanges: hunk.charChanges?.map((cc) => ({
      originalStartLineNumber: cc.modifiedStartLineNumber,
      originalStartColumn: cc.modifiedStartColumn,
      originalEndLineNumber: cc.modifiedEndLineNumber,
      originalEndColumn: cc.modifiedEndColumn,
      modifiedStartLineNumber: cc.originalStartLineNumber,
      modifiedStartColumn: cc.originalStartColumn,
      modifiedEndLineNumber: cc.originalEndLineNumber,
      modifiedEndColumn: cc.originalEndColumn
    }))
  }))
}

export function mapOriginalPositionToModified(
  position: Monaco.IPosition,
  lineChanges: readonly Monaco.editor.ILineChange[],
  readers?: DiffLineContentReaders,
  affinity: DiffEndpointAffinity = 'right'
): Monaco.IPosition | null {
  return mapPositionInternal(position, lineChanges, affinity, readers)
}

export function mapModifiedPositionToOriginal(
  position: Monaco.IPosition,
  lineChanges: readonly Monaco.editor.ILineChange[],
  readers?: DiffLineContentReaders
): Monaco.IPosition | null {
  const invertedReaders = readers
    ? {
        getSourceLineContent: readers.getTargetLineContent,
        getTargetLineContent: readers.getSourceLineContent
      }
    : undefined
  return mapPositionInternal(position, invertLineChanges(lineChanges), 'right', invertedReaders)
}
