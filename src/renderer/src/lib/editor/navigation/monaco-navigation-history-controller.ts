import type * as Monaco from 'monaco-editor'
import { useAppStore } from '@/store/index'
import { runtimeEnvironmentIdOrLocalUnlessTwin } from '@/lib/workspace/ownership/worktree-runtime-owner'
import { getRuntimeEnvironmentRevision } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import { areSameFilePaths } from './definition-candidate-ranking'
import { getNavigationModelContext } from './monaco-navigation-context'
import { editorNavigationHistory, type EditorNavigationLocation } from './navigation-history'
import {
  buildNavigationLocation,
  clearPendingNavigationRestore,
  isPendingRestoreFor,
  isPendingRestoreInWorktree,
  resolveContextExternalSource,
  resolveExternalLspHistoryToken,
  restoreCrossFileNavigationTarget
} from './navigation-history-restore-target'

export { clearPendingNavigationRestore }

export type HistoryEditorContext = {
  fileId?: string
  worktreeId: string
  filePath: string
  relativePath: string
  mode?: 'edit' | 'diff'
  diffSide?: 'original' | 'modified'
  externalSource?: 'lsp-definition'
}

// Monaco CursorChangeReason.Explicit === 3 (mouse click, keyboard nav, etc.).
const CURSOR_REASON_EXPLICIT = 3
const IGNORED_CURSOR_SOURCES = new Set([
  'model',
  'modelChange',
  'recoverFromMarkers',
  'viewState',
  'type',
  'paste',
  'cut',
  'deleteLeft',
  'deleteRight',
  'undo',
  'redo'
])

function resolveRuntimeEnvironmentId(worktreeId: string): string | null {
  return runtimeEnvironmentIdOrLocalUnlessTwin(useAppStore.getState(), worktreeId) ?? null
}

function isProgrammaticJumpSource(source: string): boolean {
  return (
    source === 'quickOpen' ||
    source === 'editor.action.gotoLine' ||
    source.startsWith('code.') ||
    source.includes('Definition')
  )
}

/** Extracts 1-based line, column, and highlight span from a Monaco range or position. */
export function extractTargetCoords(
  selectionOrPosition: Monaco.IRange | Monaco.IPosition | undefined,
  fallback: { line: number; column: number; matchLength: number }
): { line: number; column: number; matchLength: number } {
  const line =
    selectionOrPosition && 'startLineNumber' in selectionOrPosition
      ? selectionOrPosition.startLineNumber
      : (selectionOrPosition?.lineNumber ?? fallback.line)
  const column =
    selectionOrPosition && 'startColumn' in selectionOrPosition
      ? selectionOrPosition.startColumn
      : (selectionOrPosition?.column ?? fallback.column)
  const selectedSpan =
    selectionOrPosition &&
    'startLineNumber' in selectionOrPosition &&
    selectionOrPosition.startLineNumber === selectionOrPosition.endLineNumber
      ? selectionOrPosition.endColumn - selectionOrPosition.startColumn
      : 0
  return { line, column, matchLength: selectedSpan > 0 ? selectedSpan : fallback.matchLength }
}

/** Captures the active Monaco editor's cursor location for Back/Forward history origin tracking. */
export function buildEditorOriginLocation(
  source: Monaco.editor.ICodeEditor
): EditorNavigationLocation | null {
  const sourceModel = source.getModel()
  const sourceContext = sourceModel ? getNavigationModelContext(sourceModel.uri.toString()) : null
  const sourcePos = source.getPosition()
  if (!sourceContext || !sourcePos) {
    return null
  }
  const runtimeEnvironmentId = resolveRuntimeEnvironmentId(sourceContext.worktreeId)
  const externalSource = resolveContextExternalSource(
    useAppStore.getState(),
    sourceContext,
    runtimeEnvironmentId
  )
  const runtimePairingRevision =
    externalSource === 'lsp-definition' && runtimeEnvironmentId !== null
      ? getRuntimeEnvironmentRevision(runtimeEnvironmentId)
      : undefined
  return buildNavigationLocation({
    context: sourceContext,
    runtimeEnvironmentId,
    line: sourcePos.lineNumber,
    column: sourcePos.column,
    externalSource,
    runtimePairingRevision
  })
}

/** Handles same-file definition/Peek jumps while skipping duplicate history entries on unused declarations. */
export function openSameFileNavigationJump(
  source: Monaco.editor.ICodeEditor,
  selectionOrPosition?: Monaco.IRange | Monaco.IPosition
): boolean {
  const origin = buildEditorOriginLocation(source)
  if (!origin || !selectionOrPosition) {
    return false
  }
  const { line, column } = extractTargetCoords(selectionOrPosition, {
    line: origin.line,
    column: origin.column,
    matchLength: 0
  })
  const word = source
    .getModel()
    ?.getWordAtPosition({ lineNumber: origin.line, column: origin.column })
  const sameWord =
    origin.line === line &&
    (origin.column === column ||
      (Boolean(word) && column >= word!.startColumn && column <= word!.endColumn))
  if (!sameWord) {
    recordNavigationHistoryJump(origin, { ...origin, line, column })
  }
  editorNavigationHistory.runRestoring(() => {
    const pos = { lineNumber: line, column }
    source.setPosition(pos)
    source.revealPositionInCenterIfOutsideViewport(pos)
    source.focus()
  })
  return true
}

/** Records an explicit jump (e.g. Go to Definition / Peek navigation) from origin to destination. */
export function recordNavigationHistoryJump(
  origin: EditorNavigationLocation | null,
  destination: EditorNavigationLocation
): void {
  if (editorNavigationHistory.isRestoring()) {
    return
  }
  clearPendingNavigationRestore()
  if (origin) {
    editorNavigationHistory.record(origin)
  }
  editorNavigationHistory.record(destination, { forceNewEntry: true })
}

/** Subscribes to explicit cursor movements and Quick Open / Go-to-Line jumps to populate history. */
export function installEditorNavigationHistoryTracking(
  editorInstance: Monaco.editor.ICodeEditor,
  getContext: () => HistoryEditorContext | null
): () => void {
  let lastKnownPos = editorInstance.getPosition()

  const cursorSub = editorInstance.onDidChangeCursorPosition((event) => {
    const prevPos = lastKnownPos
    lastKnownPos = event.position

    if (editorNavigationHistory.isRestoring()) {
      return
    }
    const context = getContext()
    if (!context?.worktreeId || !context.filePath) {
      return
    }
    if (isPendingRestoreFor(context.worktreeId, context.filePath)) {
      if (event.source === 'mouse' || event.source === 'keyboard') {
        clearPendingNavigationRestore()
      } else {
        return
      }
    }
    if (event.source && IGNORED_CURSOR_SOURCES.has(event.source)) {
      return
    }

    const isJump = Boolean(event.source && isProgrammaticJumpSource(event.source))
    // Monaco `Cmd+Shift+O` (`code.jump`) and `Ctrl+G` emit `reason = 0 (NotSet)`; allow them explicitly.
    if (!isJump && event.reason !== CURSOR_REASON_EXPLICIT) {
      return
    }
    if (event.source === 'api') {
      return
    }

    const runtimeEnvironmentId = resolveRuntimeEnvironmentId(context.worktreeId)
    const externalSource = resolveContextExternalSource(
      useAppStore.getState(),
      context,
      runtimeEnvironmentId
    )
    const runtimePairingRevision =
      externalSource === 'lsp-definition' && runtimeEnvironmentId !== null
        ? getRuntimeEnvironmentRevision(runtimeEnvironmentId)
        : undefined
    if (isJump && prevPos) {
      editorNavigationHistory.record(
        buildNavigationLocation({
          context,
          runtimeEnvironmentId,
          line: prevPos.lineNumber,
          column: prevPos.column,
          externalSource,
          runtimePairingRevision
        })
      )
    }

    editorNavigationHistory.record(
      buildNavigationLocation({
        context,
        runtimeEnvironmentId,
        line: event.position.lineNumber,
        column: event.position.column,
        externalSource,
        runtimePairingRevision
      }),
      { forceNewEntry: isJump }
    )
  })

  return () => {
    cursorSub.dispose()
  }
}

/** Navigates Back or Forward in the active worktree's editor cursor history. */
export function navigateEditorHistory(
  direction: 'back' | 'forward',
  editorInstance: Monaco.editor.ICodeEditor,
  context: HistoryEditorContext | null
): boolean {
  if (!context?.worktreeId || !context.filePath) {
    return false
  }
  const state = useAppStore.getState()
  // During an in-flight cross-file restore, keep the committed `state.current` instead of reading an unrevealed line 1.
  const suppressLivePos = isPendingRestoreInWorktree(context.worktreeId)
  const pos = suppressLivePos ? null : editorInstance.getPosition()
  const liveRuntimeEnvironmentId = resolveRuntimeEnvironmentId(context.worktreeId)
  const liveExternalSource = resolveContextExternalSource(state, context, liveRuntimeEnvironmentId)
  const livePairingRevision =
    liveExternalSource === 'lsp-definition' && liveRuntimeEnvironmentId !== null
      ? getRuntimeEnvironmentRevision(liveRuntimeEnvironmentId)
      : undefined
  const liveCurrent: EditorNavigationLocation | null = pos
    ? buildNavigationLocation({
        context,
        runtimeEnvironmentId: liveRuntimeEnvironmentId,
        line: pos.lineNumber,
        column: pos.column,
        externalSource: liveExternalSource,
        runtimePairingRevision: livePairingRevision
      })
    : null

  const canVisit = (candidate: EditorNavigationLocation): boolean =>
    candidate.externalSource !== 'lsp-definition' ||
    resolveExternalLspHistoryToken(state, candidate) !== null
  const target =
    direction === 'back'
      ? editorNavigationHistory.back(context.worktreeId, liveCurrent, canVisit)
      : editorNavigationHistory.forward(context.worktreeId, liveCurrent, canVisit)
  if (!target) {
    return false
  }

  const sameTarget =
    areSameFilePaths(target.filePath, context.filePath) &&
    (target.mode ?? 'edit') === (context.mode ?? 'edit') &&
    (target.diffSide ?? 'modified') === (context.diffSide ?? 'modified') &&
    (target.externalSource ?? null) === (liveExternalSource ?? null)
  if (sameTarget) {
    editorNavigationHistory.runRestoring(() => {
      const nextPos = { lineNumber: target.line, column: target.column }
      editorInstance.setPosition(nextPos)
      editorInstance.revealPositionInCenterIfOutsideViewport(nextPos)
      editorInstance.focus()
    })
    return true
  }

  return restoreCrossFileNavigationTarget(state, target, () => useAppStore.getState())
}
