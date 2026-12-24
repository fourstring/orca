import type { editor } from 'monaco-editor'
import type {
  DiffTabViewAnchor,
  MonacoPaneAnchor
} from '../../../../../shared/window-ownership/tab-view-state-handoff'
import {
  EditorViewStateCache,
  setWithLRU
} from '../model-lifetime/retention/editor-view-state-cache'
import {
  buildMonacoDiffViewStateFromAnchor,
  extractDiffViewAnchorFromEditor,
  extractMonacoPaneAnchorFromViewState,
  type MinimalLineModel
} from './monaco-anchor-codec'

export type DiffViewAnchorMeta = {
  readonly activeSide: 'original' | 'modified'
  readonly hunkAnchor?: DiffTabViewAnchor['hunkAnchor']
}

export type DiffLineChangeLike = {
  readonly originalStartLineNumber: number
  readonly modifiedStartLineNumber: number
}

export const diffViewAnchorMetaCache = new EditorViewStateCache<DiffViewAnchorMeta>()
export const lastActiveSideByEditor = new WeakMap<
  editor.IStandaloneDiffEditor,
  'original' | 'modified'
>()

export function extractDiffViewAnchorFromCachedState(
  viewState: editor.IDiffEditorViewState | null | undefined,
  cachedMeta?: DiffViewAnchorMeta
): DiffTabViewAnchor | null {
  if (!viewState) {
    return null
  }
  const original = extractMonacoPaneAnchorFromViewState(viewState.original)
  const modified = extractMonacoPaneAnchorFromViewState(viewState.modified)
  if (!original && !modified) {
    return null
  }
  return {
    kind: 'diff',
    activeSide: cachedMeta?.activeSide ?? 'modified',
    ...(original ? { original } : {}),
    ...(modified ? { modified } : {}),
    ...(cachedMeta?.hunkAnchor ? { hunkAnchor: cachedMeta.hunkAnchor } : {})
  }
}

function shiftPaneAnchor(
  pane: MonacoPaneAnchor | undefined,
  delta: number
): MonacoPaneAnchor | undefined {
  if (!pane || delta === 0) {
    return pane
  }
  return {
    ...pane,
    ...(pane.firstVisibleLine !== undefined
      ? { firstVisibleLine: Math.max(1, pane.firstVisibleLine + delta) }
      : {}),
    ...(pane.selections
      ? {
          selections: pane.selections.map((sel) => ({
            ...sel,
            selectionStartLineNumber: Math.max(1, sel.selectionStartLineNumber + delta),
            positionLineNumber: Math.max(1, sel.positionLineNumber + delta)
          }))
        }
      : {}),
    ...(pane.foldedRanges
      ? {
          foldedRanges: pane.foldedRanges.map((range) => ({
            startLineNumber: Math.max(1, range.startLineNumber + delta),
            endLineNumber: Math.max(2, range.endLineNumber + delta)
          }))
        }
      : {})
  }
}

/** Adjust restored diff view state when lines above the recorded hunk shifted before async diff completed. */
export function resolveDiffHunkAdjustedViewState(params: {
  readonly anchor: DiffTabViewAnchor
  readonly lineChanges: readonly DiffLineChangeLike[] | null | undefined
  readonly originalModel: MinimalLineModel | null
  readonly modifiedModel: MinimalLineModel | null
}): editor.IDiffEditorViewState | null {
  const { anchor, lineChanges, originalModel, modifiedModel } = params
  const hunk = anchor.hunkAnchor
  if (!hunk || !lineChanges || lineChanges.length === 0) {
    return null
  }
  const matched =
    lineChanges.find(
      (c) =>
        c.originalStartLineNumber === hunk.originalStartLine &&
        c.modifiedStartLineNumber === hunk.modifiedStartLine
    ) ??
    (hunk.originalStartLine > 0
      ? lineChanges.find((c) => c.originalStartLineNumber === hunk.originalStartLine)
      : undefined) ??
    (hunk.modifiedStartLine > 0
      ? lineChanges.find((c) => c.modifiedStartLineNumber === hunk.modifiedStartLine)
      : undefined) ??
    (hunk.hunkIndex !== undefined && hunk.hunkIndex >= 0 && hunk.hunkIndex < lineChanges.length
      ? lineChanges[hunk.hunkIndex]
      : undefined)
  if (!matched) {
    return null
  }
  const origDelta =
    hunk.originalStartLine > 0 && matched.originalStartLineNumber > 0
      ? matched.originalStartLineNumber - hunk.originalStartLine
      : 0
  const modDelta =
    hunk.modifiedStartLine > 0 && matched.modifiedStartLineNumber > 0
      ? matched.modifiedStartLineNumber - hunk.modifiedStartLine
      : 0
  if (origDelta === 0 && modDelta === 0) {
    return null
  }
  return buildMonacoDiffViewStateFromAnchor(
    {
      ...anchor,
      original: shiftPaneAnchor(anchor.original, origDelta),
      modified: shiftPaneAnchor(anchor.modified, modDelta)
    },
    originalModel,
    modifiedModel
  )
}

export function snapshotDiffViewAnchorMeta(
  diffEditor: editor.IStandaloneDiffEditor | null,
  modelKey: string,
  fileId: string | undefined,
  tabId: string | undefined
): void {
  if (!diffEditor) {
    return
  }
  const lastSide = lastActiveSideByEditor.get(diffEditor)
  const anchor = extractDiffViewAnchorFromEditor(diffEditor, lastSide)
  const owner = fileId && tabId ? { fileId, tabId } : undefined
  setWithLRU(
    diffViewAnchorMetaCache,
    modelKey,
    {
      activeSide: anchor?.activeSide ?? lastSide ?? 'modified',
      ...(anchor?.hunkAnchor ? { hunkAnchor: anchor.hunkAnchor } : {})
    },
    undefined,
    owner
  )
}
