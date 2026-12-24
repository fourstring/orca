import type { editor, ISelection } from 'monaco-editor'
import {
  TAB_VIEW_STATE_LIMITS,
  type CodeTabViewAnchor,
  type DiffTabViewAnchor,
  type MonacoFoldRangeAnchor,
  type MonacoPaneAnchor,
  type MonacoSelectionAnchor
} from '../../../../../shared/window-ownership/tab-view-state-handoff'

export type MinimalLineModel = {
  getLineCount(): number
  getLineMaxColumn(lineNumber: number): number
}

type FoldingContributionState = {
  readonly collapsedRegions?: readonly {
    readonly startLineNumber: number
    readonly endLineNumber: number
  }[]
}

function extractFoldedRanges(
  viewState: editor.ICodeEditorViewState | null | undefined
): MonacoFoldRangeAnchor[] | undefined {
  const folding = viewState?.contributionsState?.['editor.contrib.folding'] as
    | FoldingContributionState
    | undefined
  const regions = folding?.collapsedRegions
  if (!Array.isArray(regions) || regions.length === 0) {
    return undefined
  }
  const folded: MonacoFoldRangeAnchor[] = []
  for (const region of regions) {
    if (folded.length >= TAB_VIEW_STATE_LIMITS.maxFoldedRanges) {
      break
    }
    if (
      typeof region?.startLineNumber === 'number' &&
      typeof region?.endLineNumber === 'number' &&
      region.startLineNumber >= 1 &&
      region.endLineNumber > region.startLineNumber
    ) {
      folded.push({
        startLineNumber: Math.floor(region.startLineNumber),
        endLineNumber: Math.floor(region.endLineNumber)
      })
    }
  }
  return folded.length > 0 ? folded : undefined
}

function extractSelectionsFromViewState(
  viewState: editor.ICodeEditorViewState | null | undefined,
  fallbackSelections?: readonly ISelection[] | null
): MonacoSelectionAnchor[] | undefined {
  const cursorState = viewState?.cursorState
  if (Array.isArray(cursorState) && cursorState.length > 0) {
    return cursorState.slice(0, TAB_VIEW_STATE_LIMITS.maxSelections).map((entry) => ({
      selectionStartLineNumber: entry.selectionStart.lineNumber,
      selectionStartColumn: entry.selectionStart.column,
      positionLineNumber: entry.position.lineNumber,
      positionColumn: entry.position.column
    }))
  }
  if (fallbackSelections && fallbackSelections.length > 0) {
    return fallbackSelections.slice(0, TAB_VIEW_STATE_LIMITS.maxSelections).map((sel) => ({
      selectionStartLineNumber: sel.selectionStartLineNumber,
      selectionStartColumn: sel.selectionStartColumn,
      positionLineNumber: sel.positionLineNumber,
      positionColumn: sel.positionColumn
    }))
  }
  return undefined
}

const nonNegFinite = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined

export function extractMonacoPaneAnchorFromViewState(
  viewState: editor.ICodeEditorViewState | null | undefined,
  fallbackScrollTop?: number,
  fallbackSelections?: readonly ISelection[] | null,
  lineCount?: number
): MonacoPaneAnchor | null {
  const vs = viewState?.viewState
  const selections = extractSelectionsFromViewState(viewState, fallbackSelections)
  const foldedRanges = extractFoldedRanges(viewState)
  const firstVisibleLine =
    vs?.firstPosition?.lineNumber ??
    selections?.[0]?.positionLineNumber ??
    (fallbackScrollTop !== undefined ? 1 : undefined)
  if (firstVisibleLine === undefined && fallbackScrollTop === undefined && !selections) {
    return null
  }
  const col = vs?.firstPosition?.column
  const firstVisibleColumn = typeof col === 'number' && col >= 1 ? Math.floor(col) : undefined
  const delta = vs?.firstPositionDeltaTop
  const firstVisibleDeltaTop =
    typeof delta === 'number' && Number.isFinite(delta) ? delta : undefined
  const scrollLeft = nonNegFinite(vs?.scrollLeft)
  const safeScrollTop = nonNegFinite(fallbackScrollTop)
  return {
    ...(firstVisibleLine !== undefined
      ? { firstVisibleLine: Math.max(1, Math.floor(firstVisibleLine)) }
      : {}),
    ...(firstVisibleColumn !== undefined ? { firstVisibleColumn } : {}),
    ...(firstVisibleDeltaTop !== undefined ? { firstVisibleDeltaTop } : {}),
    ...(scrollLeft !== undefined ? { scrollLeft } : {}),
    ...(safeScrollTop !== undefined ? { fallbackScrollTop: safeScrollTop } : {}),
    ...(selections ? { selections } : {}),
    ...(foldedRanges ? { foldedRanges } : {}),
    ...(lineCount !== undefined && lineCount >= 1 ? { lineCount: Math.floor(lineCount) } : {})
  }
}

export function extractCodeViewAnchorFromViewState(
  viewState: editor.ICodeEditorViewState | null | undefined,
  fallbackScrollTop?: number,
  fallbackSelections?: readonly ISelection[] | null
): CodeTabViewAnchor | null {
  const pane = extractMonacoPaneAnchorFromViewState(
    viewState,
    fallbackScrollTop,
    fallbackSelections
  )
  return pane ? { kind: 'code', ...pane } : null
}

export function extractCodeViewAnchorFromEditor(
  editorInstance: editor.IStandaloneCodeEditor | null
): CodeTabViewAnchor | null {
  const model = editorInstance?.getModel()
  if (!editorInstance || !model) {
    return null
  }
  const pane = extractMonacoPaneAnchorFromViewState(
    editorInstance.saveViewState(),
    editorInstance.getScrollTop(),
    editorInstance.getSelections(),
    model.getLineCount()
  )
  if (!pane) {
    return null
  }
  const scrollLeft = editorInstance.getScrollLeft()
  return {
    kind: 'code',
    ...pane,
    ...(Number.isFinite(scrollLeft) && scrollLeft >= 0 ? { scrollLeft } : {})
  }
}

const clampLine = (line: number, model: MinimalLineModel): number =>
  Math.max(1, Math.min(Math.floor(line), Math.max(1, model.getLineCount())))

const clampColumn = (line: number, column: number, model: MinimalLineModel): number =>
  Math.max(1, Math.min(Math.floor(column), Math.max(1, model.getLineMaxColumn(line))))

export function buildMonacoCodeViewStateFromAnchor(
  anchor: MonacoPaneAnchor,
  model: MinimalLineModel
): editor.ICodeEditorViewState {
  const lineCount = Math.max(1, model.getLineCount())
  const firstLine = clampLine(anchor.firstVisibleLine ?? 1, model)
  const firstCol = clampColumn(firstLine, anchor.firstVisibleColumn ?? 1, model)
  const rawSelections =
    anchor.selections && anchor.selections.length > 0
      ? anchor.selections
      : [
          {
            selectionStartLineNumber: firstLine,
            selectionStartColumn: 1,
            positionLineNumber: firstLine,
            positionColumn: 1
          }
        ]
  const cursorState = rawSelections.slice(0, TAB_VIEW_STATE_LIMITS.maxSelections).map((sel) => {
    const startLine = clampLine(sel.selectionStartLineNumber, model)
    const endLine = clampLine(sel.positionLineNumber, model)
    return {
      inSelectionMode: startLine !== endLine || sel.selectionStartColumn !== sel.positionColumn,
      selectionStart: {
        lineNumber: startLine,
        column: clampColumn(startLine, sel.selectionStartColumn, model)
      },
      position: {
        lineNumber: endLine,
        column: clampColumn(endLine, sel.positionColumn, model)
      }
    }
  })
  const contributionsState: Record<string, unknown> = {}
  if (anchor.foldedRanges && anchor.foldedRanges.length > 0) {
    const validFolds: { startLineNumber: number; endLineNumber: number }[] = []
    let prevEnd = 0
    for (const range of anchor.foldedRanges) {
      const start = Math.floor(range.startLineNumber)
      const end = Math.floor(range.endLineNumber)
      if (start >= 1 && end > start && end <= lineCount && start > prevEnd) {
        validFolds.push({ startLineNumber: start, endLineNumber: end })
        prevEnd = end
      }
    }
    if (validFolds.length > 0) {
      contributionsState['editor.contrib.folding'] = {
        lineCount,
        collapsedRegions: validFolds
      }
    }
  }
  return {
    cursorState,
    viewState: {
      scrollLeft: anchor.scrollLeft ?? 0,
      firstPosition: { lineNumber: firstLine, column: firstCol },
      firstPositionDeltaTop: anchor.firstVisibleDeltaTop ?? 0
    },
    contributionsState
  }
}

export function extractDiffViewAnchorFromEditor(
  diffEditor: editor.IStandaloneDiffEditor | null,
  lastActiveSide?: 'original' | 'modified'
): DiffTabViewAnchor | null {
  const models = diffEditor?.getModel()
  if (!diffEditor || !models) {
    return null
  }
  const saved = diffEditor.saveViewState()
  const origEditor = diffEditor.getOriginalEditor()
  const modEditor = diffEditor.getModifiedEditor()
  const readPane = (
    pane: editor.ICodeEditorViewState | null | undefined,
    ed: editor.ICodeEditor,
    model: editor.ITextModel | null
  ) =>
    extractMonacoPaneAnchorFromViewState(
      pane,
      ed.getScrollTop(),
      ed.getSelections(),
      model?.getLineCount()
    )
  const original = readPane(saved?.original, origEditor, models.original)
  const modified = readPane(saved?.modified, modEditor, models.modified)
  if (!original && !modified) {
    return null
  }
  const activeSide: 'original' | 'modified' = origEditor.hasTextFocus()
    ? 'original'
    : modEditor.hasTextFocus()
      ? 'modified'
      : (lastActiveSide ?? 'modified')
  const changes = diffEditor.getLineChanges()
  let hunkAnchor: DiffTabViewAnchor['hunkAnchor']
  const refLine =
    activeSide === 'original'
      ? (original?.firstVisibleLine ?? modified?.firstVisibleLine)
      : (modified?.firstVisibleLine ?? original?.firstVisibleLine)
  if (changes && changes.length > 0 && refLine !== undefined) {
    const useOrig = activeSide === 'original' && original?.firstVisibleLine !== undefined
    const bestIndex = changes.reduce(
      (best, cur, i) =>
        Math.abs((useOrig ? cur.originalStartLineNumber : cur.modifiedStartLineNumber) - refLine) <
        Math.abs(
          (useOrig
            ? changes[best]!.originalStartLineNumber
            : changes[best]!.modifiedStartLineNumber) - refLine
        )
          ? i
          : best,
      0
    )
    const best = changes[bestIndex]!
    hunkAnchor = {
      hunkIndex: bestIndex,
      originalStartLine: Math.max(0, best.originalStartLineNumber),
      modifiedStartLine: Math.max(0, best.modifiedStartLineNumber)
    }
  }
  return {
    kind: 'diff',
    activeSide,
    ...(original ? { original } : {}),
    ...(modified ? { modified } : {}),
    ...(hunkAnchor ? { hunkAnchor } : {})
  }
}

export function buildMonacoDiffViewStateFromAnchor(
  anchor: DiffTabViewAnchor,
  originalModel: MinimalLineModel | null,
  modifiedModel: MinimalLineModel | null
): editor.IDiffEditorViewState | null {
  const original =
    anchor.original && originalModel
      ? buildMonacoCodeViewStateFromAnchor(anchor.original, originalModel)
      : null
  const modified =
    anchor.modified && modifiedModel
      ? buildMonacoCodeViewStateFromAnchor(anchor.modified, modifiedModel)
      : null
  return original || modified ? { original, modified } : null
}
