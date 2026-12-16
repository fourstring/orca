import { useEffect, useLayoutEffect, useRef } from 'react'
import type { editor } from 'monaco-editor'
import { stripLeadingUtf8Bom } from '../../../../../../shared/inline-chat/inline-chat-path-validation'
import {
  beginProgrammaticContentSync,
  endProgrammaticContentSync
} from './monaco-programmatic-sync'

export type MonacoContentSyncMode = 'undoable' | 'undoable-draft' | 'read-only-live-tail'
/** Mount-only: a stale retained model's undo entries describe text that no longer exists. */
type MonacoMountSyncMode = MonacoContentSyncMode | 'reset-history'

/** Prefix a draft starting with literal U+FEFF so Monaco createModel/setValue absorbs only the synthetic BOM. */
export function encodeMonacoModelInitialContent(content: string, isDraft: boolean): string {
  return isDraft && content.charCodeAt(0) === 0xfeff ? `\uFEFF${content}` : content
}

export function resolveDiffControlledModified(
  modifiedContent: string,
  mountedAndEditable: boolean,
  isDraft: boolean
): string {
  return mountedAndEditable
    ? isDraft
      ? modifiedContent
      : stripLeadingUtf8Bom(modifiedContent)
    : encodeMonacoModelInitialContent(modifiedContent, isDraft)
}

/** Compute controlled DiffEditor modified text and track programmatic updates to filter echoes. */
export function useDiffControlledModified(
  mountedDiffEditor: editor.IStandaloneDiffEditor | null,
  editable: boolean,
  modifiedContent: string,
  isDraft: boolean,
  pendingRef: { current: string | null }
): string {
  const controlled = resolveDiffControlledModified(
    modifiedContent,
    Boolean(mountedDiffEditor && editable),
    isDraft
  )
  const prevRef = useRef(controlled)
  useLayoutEffect(() => {
    const prev = prevRef.current
    prevRef.current = controlled
    const ed = mountedDiffEditor?.getModifiedEditor()
    if (ed && editable && controlled !== prev && ed.getValue() !== controlled) {
      pendingRef.current = controlled
    }
  }, [mountedDiffEditor, editable, controlled, pendingRef])
  useEffect(() => {
    pendingRef.current = null
  }, [mountedDiffEditor, editable, controlled, pendingRef])
  return controlled
}

export function matchesPendingControlledModified(
  pending: string | null,
  model: editor.ITextModel | null,
  currentContent: string
): boolean {
  return (
    pending !== null &&
    currentContent === (model ? normalizeToModelEol(pending, model, currentContent) : pending)
  )
}

export type DiffModifiedSyncTarget = { readonly modifiedContent: string; readonly isDraft: boolean }

/** Reconcile a diff modified model's text, EOL, and leading UTF-8 BOM with reset undo history. */
export function syncDiffModifiedModelContent(
  model: editor.ITextModel | null | undefined,
  modifiedContent: string,
  isDraft: boolean
): boolean {
  if (!model) {
    return false
  }
  const hasDiskBom = !isDraft && modifiedContent.charCodeAt(0) === 0xfeff
  const rawTarget = hasDiskBom ? modifiedContent.slice(1) : modifiedContent
  adoptIncomingLineEnding(model, rawTarget)
  const target = normalizeToModelEol(rawTarget, model, model.getValue())
  const encodedTarget = hasDiskBom
    ? `\uFEFF${target}`
    : encodeMonacoModelInitialContent(target, isDraft)
  if (
    model.getValue() === target &&
    (!hasDiskBom || model.getValue(undefined, true) === encodedTarget)
  ) {
    return false
  }
  const eol = model.getEndOfLineSequence()
  model.setValue(encodedTarget)
  model.setEOL(eol)
  return true
}

export function syncKeptDiffDraftOnMount(
  model: editor.ITextModel | null,
  draftContent: string,
  isDraft: boolean
): void {
  if (isDraft) {
    syncDiffModifiedModelContent(model, draftContent, true)
  }
}

/** Reconcile swapped/kept diff modified models and filter programmatic controlled-edit echoes. */
export function bindEditableDiffModifiedModelSync(args: {
  readonly modifiedEditor: editor.IStandaloneCodeEditor
  readonly getTarget: () => DiffModifiedSyncTarget
  readonly pendingRef: { current: string | null }
  readonly syncOnMount?: boolean
  readonly onSuppressedControlledEdit?: () => void
  readonly onUserContentChange: (content: string) => void
}): () => void {
  let syncingModifiedModel = false
  const reconcileModel = (fromMount: boolean): void => {
    syncingModifiedModel = true
    try {
      const { modifiedContent, isDraft } = args.getTarget()
      syncDiffModifiedModelContent(args.modifiedEditor.getModel(), modifiedContent, isDraft)
      if (!fromMount && !isDraft) {
        args.onSuppressedControlledEdit?.()
      }
    } finally {
      syncingModifiedModel = false
    }
  }
  if (args.syncOnMount) {
    reconcileModel(true)
  }
  const modelSwapSub = args.modifiedEditor.onDidChangeModel(() => reconcileModel(false))
  const modelContentSub = args.modifiedEditor.onDidChangeModelContent(() => {
    if (syncingModifiedModel) {
      return
    }
    const current = args.modifiedEditor.getValue()
    const mod = args.modifiedEditor.getModel()
    if (matchesPendingControlledModified(args.pendingRef.current, mod, current)) {
      args.pendingRef.current = null
      args.onSuppressedControlledEdit?.()
      return
    }
    args.onUserContentChange(current)
  })
  return () => {
    modelSwapSub.dispose()
    modelContentSub.dispose()
  }
}

export function normalizeToModelEol(
  content: string,
  model: editor.ITextModel,
  currentContent: string
): string {
  const eol = model.getEOL()
  // Compare normalized EOLs because Monaco cannot retain the filesystem’s raw line endings.
  if ((eol === '\n' && !content.includes('\r')) || content === currentContent) {
    return content
  }
  const separators = eol === '\r\n' ? /\r(?!\n)|(?<!\r)\n/g : /\r\n|\r|\n/g
  return content.replace(separators, eol)
}

/** A model without line breaks takes the ending of incoming text that has them, as a fresh load would. */
function adoptIncomingLineEnding(model: editor.ITextModel, content: string): void {
  const firstBreak = content.search(/\r\n|\n|\r/)
  if (firstBreak === -1 || model.getLineCount() > 1) {
    return
  }
  const eol = content.startsWith('\r\n', firstBreak) ? '\r\n' : '\n'
  if (model.getEOL() !== eol) {
    // Literal EndOfLineSequence values (LF = 0, CRLF = 1) keep this free of the Monaco runtime.
    model.setEOL(eol === '\r\n' ? 1 : 0)
  }
}

function applyModelEdit(
  editorInstance: editor.IStandaloneCodeEditor,
  model: editor.ITextModel,
  edit: editor.IIdentifiedSingleEditOperation,
  mode: MonacoContentSyncMode,
  withUndoStops: boolean
): void {
  if (mode === 'read-only-live-tail') {
    // Machine-owned live tails need no undo; recording them retains another growing log copy.
    model.applyEdits([edit])
    return
  }
  if (withUndoStops) {
    editorInstance.pushUndoStop()
  }
  model.pushEditOperations([], [edit], () => null)
  if (withUndoStops) {
    editorInstance.pushUndoStop()
  }
}

function replaceModelContent(
  editorInstance: editor.IStandaloneCodeEditor,
  model: editor.ITextModel,
  content: string,
  mode: MonacoMountSyncMode,
  withUndoStops: boolean
): void {
  if (mode === 'reset-history') {
    // setValue drops undo entries that describe replaced text, but re-detects the EOL from it.
    const eol = model.getEndOfLineSequence()
    model.setValue(encodeMonacoModelInitialContent(content, true))
    model.setEOL(eol)
    return
  }
  const fullRange = model.getFullModelRange()
  const viewState = mode !== 'read-only-live-tail' ? editorInstance.saveViewState() : null
  applyModelEdit(editorInstance, model, { range: fullRange, text: content }, mode, withUndoStops)
  if (viewState) {
    editorInstance.restoreViewState(viewState)
  }
}

/** Reconcile retained models on remount: the React wrapper skips its initial value sync, hiding intervening external writes. */
export function syncContentOnMount(
  editorInstance: editor.IStandaloneCodeEditor,
  content: string,
  mode: MonacoMountSyncMode = 'undoable',
  currentContentSnapshot?: string
): boolean {
  const model = editorInstance.getModel()
  if (!model) {
    return false
  }
  const modelContent = currentContentSnapshot ?? model.getValue()
  const syncedContent =
    mode === 'reset-history' || mode === 'undoable-draft' ? content : stripLeadingUtf8Bom(content)
  adoptIncomingLineEnding(model, syncedContent)
  const normalizedContent = normalizeToModelEol(syncedContent, model, modelContent)
  const needsResetBom =
    mode === 'reset-history' &&
    normalizedContent.charCodeAt(0) === 0xfeff &&
    model.getValue(undefined, true) !== encodeMonacoModelInitialContent(normalizedContent, true)
  if (modelContent === normalizedContent && !needsResetBom) {
    return false
  }
  // Avoid an undo stop on mount that would let Undo restore pre-remount text.
  replaceModelContent(editorInstance, model, normalizedContent, mode, false)
  return true
}

/** Sync mounted prop updates; callers filter their own emitted-content echoes first. */
export function syncContentUpdate(
  editorInstance: editor.IStandaloneCodeEditor,
  content: string,
  mode: MonacoContentSyncMode = 'undoable'
): void {
  const model = editorInstance.getModel()
  if (!model) {
    return
  }
  const currentContent = model.getValue()
  const syncedContent = mode === 'undoable-draft' ? content : stripLeadingUtf8Bom(content)
  adoptIncomingLineEnding(model, syncedContent)
  const normalizedContent = normalizeToModelEol(syncedContent, model, currentContent)
  if (currentContent === normalizedContent) {
    return
  }
  if (currentContent.length === normalizedContent.length) {
    replaceModelContent(editorInstance, model, normalizedContent, mode, true)
    return
  }
  if (
    normalizedContent.length > currentContent.length &&
    normalizedContent.startsWith(currentContent)
  ) {
    // Append in place to preserve viewport, selection, find and tokenization state above the new text.
    const fullRange = model.getFullModelRange()
    applyModelEdit(
      editorInstance,
      model,
      {
        range: {
          startLineNumber: fullRange.endLineNumber,
          startColumn: fullRange.endColumn,
          endLineNumber: fullRange.endLineNumber,
          endColumn: fullRange.endColumn
        },
        text: normalizedContent.slice(currentContent.length)
      },
      mode,
      true
    )
    return
  }
  replaceModelContent(editorInstance, model, normalizedContent, mode, true)
}

/** Reconcile a leading-U+FEFF string whose draft-vs-disk interpretation flipped without changing content. */
export function syncContentOnModeChange(
  editorInstance: editor.IStandaloneCodeEditor | null,
  modelKey: string,
  content: string,
  mode: MonacoContentSyncMode,
  prevModeRef: { current: MonacoContentSyncMode },
  canPush: () => boolean,
  lastSyncedContentRef: { current: string },
  isApplyingProgrammaticContentRef: { current: boolean }
): void {
  const prev = prevModeRef.current
  prevModeRef.current = mode
  if (
    prev === mode ||
    content.charCodeAt(0) !== 0xfeff ||
    !editorInstance ||
    editorInstance.getModel()?.uri.toString() !== modelKey ||
    !canPush()
  ) {
    return
  }
  beginProgrammaticContentSync(modelKey)
  isApplyingProgrammaticContentRef.current = true
  try {
    syncContentUpdate(editorInstance, content, mode)
    lastSyncedContentRef.current = content
  } finally {
    isApplyingProgrammaticContentRef.current = false
    endProgrammaticContentSync(modelKey)
  }
}
