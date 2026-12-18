import type * as Monaco from 'monaco-editor'
import type {
  LspPosition,
  LspRange
} from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  lspPositionToMonaco,
  monacoPositionToLsp
} from '../monaco-bridge/lsp-monaco-protocol-codec'
import {
  invertLineChanges,
  mapModifiedPositionToOriginal,
  mapOriginalPositionToModified,
  type DiffLineChangesProvider,
  type DiffLineContentReaders
} from './diff-hunk-line-projection'

export {
  invertLineChanges,
  mapModifiedPositionToOriginal,
  mapOriginalPositionToModified,
  type DiffLineChangesProvider,
  type DiffLineContentReaders
}

function compareLineCol(aLine: number, aCol: number, bLine: number, bCol: number): number {
  return aLine !== bLine ? aLine - bLine : aCol - bCol
}

export function mapRangeAcrossLineChanges(
  range: Monaco.IRange,
  lineChanges: readonly Monaco.editor.ILineChange[],
  readers?: DiffLineContentReaders
): Monaco.IRange | null {
  const isEmpty =
    range.startLineNumber === range.endLineNumber && range.startColumn === range.endColumn
  const start = mapOriginalPositionToModified(
    { lineNumber: range.startLineNumber, column: range.startColumn },
    lineChanges,
    readers
  )
  if (!start) {
    return null
  }
  if (isEmpty) {
    return {
      startLineNumber: start.lineNumber,
      startColumn: start.column,
      endLineNumber: start.lineNumber,
      endColumn: start.column
    }
  }
  const end = mapOriginalPositionToModified(
    { lineNumber: range.endLineNumber, column: range.endColumn },
    lineChanges,
    readers,
    'left'
  )
  if (!end || compareLineCol(end.lineNumber, end.column, start.lineNumber, start.column) < 0) {
    return null
  }
  return {
    startLineNumber: start.lineNumber,
    startColumn: start.column,
    endLineNumber: end.lineNumber,
    endColumn: end.column
  }
}

export class DiffHunkPositionMapper {
  constructor(
    private readonly options: {
      getLineChanges: DiffLineChangesProvider
      areBuffersIdentical?: () => boolean
      getOriginalLineContent?: (lineNumber: number) => string | null
      getModifiedLineContent?: (lineNumber: number) => string | null
    }
  ) {}

  private resolveChanges(): readonly Monaco.editor.ILineChange[] | null {
    const changes = this.options.getLineChanges()
    if (changes !== null) {
      return changes
    }
    return this.options.areBuffersIdentical?.() === true ? [] : null
  }

  private forwardReaders(): DiffLineContentReaders {
    return {
      getSourceLineContent: this.options.getOriginalLineContent,
      getTargetLineContent: this.options.getModifiedLineContent
    }
  }

  private reverseReaders(): DiffLineContentReaders {
    return {
      getSourceLineContent: this.options.getModifiedLineContent,
      getTargetLineContent: this.options.getOriginalLineContent
    }
  }

  hasMapping(): boolean {
    return this.resolveChanges() !== null
  }

  mapPositionToLsp(position: Monaco.IPosition): LspPosition | null {
    const changes = this.resolveChanges()
    if (!changes) {
      return null
    }
    const mapped = mapOriginalPositionToModified(position, changes, this.forwardReaders())
    return mapped ? monacoPositionToLsp(mapped) : null
  }

  mapRangeToLsp(range: Monaco.IRange): LspRange | null {
    const changes = this.resolveChanges()
    if (!changes) {
      return null
    }
    const mapped = mapRangeAcrossLineChanges(range, changes, this.forwardReaders())
    if (!mapped) {
      return null
    }
    return {
      start: monacoPositionToLsp({
        lineNumber: mapped.startLineNumber,
        column: mapped.startColumn
      }),
      end: monacoPositionToLsp({ lineNumber: mapped.endLineNumber, column: mapped.endColumn })
    }
  }

  mapRangeFromLsp(range: LspRange): Monaco.IRange | null {
    const changes = this.resolveChanges()
    if (!changes) {
      return null
    }
    const start = lspPositionToMonaco(range.start)
    const end = lspPositionToMonaco(range.end)
    return mapRangeAcrossLineChanges(
      {
        startLineNumber: start.lineNumber,
        startColumn: start.column,
        endLineNumber: end.lineNumber,
        endColumn: end.column
      },
      invertLineChanges(changes),
      this.reverseReaders()
    )
  }
}
