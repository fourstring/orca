import { useEffect, useRef } from 'react'
import type { editor } from 'monaco-editor'
import { stripLeadingUtf8Bom } from '../../../../../../shared/inline-chat/inline-chat-path-validation'
import {
  beginProgrammaticContentSync,
  endProgrammaticContentSync
} from './monaco-programmatic-sync'

type DiffEditor = editor.IStandaloneDiffEditor
type CodeEditor = editor.IStandaloneCodeEditor
type TextModel = editor.ITextModel

export type MonacoContentSyncMode = 'undoable' | 'undoable-draft' | 'read-only-live-tail'
/** Mount-only: a stale retained model's undo entries describe text that no longer exists. */
type MonacoMountSyncMode = MonacoContentSyncMode | 'reset-history'

/** Prefix a draft starting with literal U+FEFF so Monaco createModel/setValue absorbs only the synthetic BOM. */
export function encodeMonacoModelInitialContent(content: string, isDraft: boolean): string {
  return isDraft && content.charCodeAt(0) === 0xfeff ? `\uFEFF${content}` : content
}

export type MountedDiffEditorState = {
  readonly editor: DiffEditor
  readonly initialModified: string
  readonly mountedContent: string
  readonly mountedIsDraft: boolean
}

export function createMountedDiffState(
  editor: DiffEditor,
  mountedContent: string,
  mountedIsDraft: boolean
): MountedDiffEditorState {
  const initialModified = encodeMonacoModelInitialContent(mountedContent, mountedIsDraft)
  return { editor, initialModified, mountedContent, mountedIsDraft }
}

type DiffSyncPrev = { ed: DiffEditor | null; path?: string; text: string; draft: boolean }

function applyDiffModifiedUpdate(
  diffEd: DiffEditor,
  editable: boolean,
  text: string,
  draft: boolean,
  pendingRef: { current: string | null }
): void {
  const ed = diffEd.getModifiedEditor()
  const mod = ed.getModel()
  if (!mod || !editable) {
    syncDiffModifiedModelContent(mod, text, draft)
    return
  }
  const target = resolveModelTarget(mod, text, draft, ed.getValue())
  if (ed.getValue() === target) {
    return
  }
  pendingRef.current = target
  try {
    ed.executeEdits('', [{ range: mod.getFullModelRange(), text: target, forceMoveMarkers: true }])
    ed.pushUndoStop()
  } finally {
    pendingRef.current = null
  }
}

/** Keep DiffEditor's modified prop frozen post-mount and apply genuine updates with normalized EOL/BOM. */
export function useDiffControlledModified(
  mountedDiff: MountedDiffEditorState | null,
  editable: boolean,
  text: string,
  draft: boolean,
  pendingRef: { current: string | null },
  path?: string
): string {
  const prevRef = useRef<DiffSyncPrev>({ ed: null, path, text, draft })
  useEffect(() => {
    if (!mountedDiff) {
      prevRef.current = { ed: null, path, text, draft }
      return
    }
    const { editor: diffEd, mountedContent, mountedIsDraft } = mountedDiff
    if (prevRef.current.ed !== diffEd) {
      const mountPath = prevRef.current.ed === null ? prevRef.current.path : path
      prevRef.current = { ed: diffEd, path: mountPath, text: mountedContent, draft: mountedIsDraft }
    }
    const prev = prevRef.current
    if (text === prev.text && draft === prev.draft && (editable || path === prev.path)) {
      return
    }
    prevRef.current = { ed: diffEd, path, text, draft }
    applyDiffModifiedUpdate(diffEd, editable, text, draft, pendingRef)
  }, [mountedDiff, editable, text, draft, pendingRef, path])
  return mountedDiff?.initialModified ?? encodeMonacoModelInitialContent(text, draft)
}

export function matchesPendingControlledModified(
  pending: string | null,
  model: TextModel | null,
  cur: string
): boolean {
  return pending !== null && cur === (model ? normalizeToModelEol(pending, model, cur) : pending)
}

export type DiffModifiedSyncTarget = { readonly modifiedContent: string; readonly isDraft: boolean }

function detectLineEnding(content: string): '\r\n' | '\n' | null {
  const firstBreak = content.search(/\r\n|\n|\r/)
  return firstBreak === -1 ? null : content.startsWith('\r\n', firstBreak) ? '\r\n' : '\n'
}

function normalizeLineEndings(content: string, eol: '\r\n' | '\n'): string {
  const sep = eol === '\r\n' ? /\r(?!\n)|(?<!\r)\n/g : /\r\n|\r|\n/g
  return eol === '\n' && !content.includes('\r') ? content : content.replace(sep, eol)
}

function resolveModelTarget(m: TextModel, content: string, keepBom: boolean, cur: string): string {
  const raw = keepBom ? content : stripLeadingUtf8Bom(content)
  adoptIncomingLineEnding(m, raw)
  return normalizeToModelEol(raw, m, cur)
}

/** Reconcile a diff modified model's text, EOL, and leading UTF-8 BOM with reset undo history. */
export function syncDiffModifiedModelContent(
  model: TextModel | null | undefined,
  modifiedContent: string,
  isDraft: boolean
): boolean {
  if (!model) {
    return false
  }
  const hasDiskBom = !isDraft && modifiedContent.charCodeAt(0) === 0xfeff
  const raw = hasDiskBom ? modifiedContent.slice(1) : modifiedContent
  const incomingEol = detectLineEnding(raw)
  const target = incomingEol ? normalizeLineEndings(raw, incomingEol) : raw
  const encoded = hasDiskBom ? `\uFEFF${target}` : encodeMonacoModelInitialContent(target, isDraft)
  const eolMatches = incomingEol === null || model.getEOL() === incomingEol
  const bomMatches = isDraft || model.getValue(undefined, true) === encoded
  if (eolMatches && model.getValue() === target && bomMatches) {
    return false
  }
  model.setValue(encoded)
  if (incomingEol !== null) {
    model.setEOL(incomingEol === '\r\n' ? 1 : 0)
  }
  return true
}

export function syncKeptDiffDraftOnMount(m: TextModel | null, text: string, draft: boolean): void {
  if (draft) {
    syncDiffModifiedModelContent(m, text, true)
  }
}

/** Reconcile swapped/kept diff modified models and filter programmatic controlled-edit echoes. */
export function bindEditableDiffModifiedModelSync(args: {
  readonly modifiedEditor: CodeEditor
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

export function normalizeToModelEol(content: string, model: TextModel, cur: string): string {
  const eol = model.getEOL() === '\r\n' ? '\r\n' : '\n'
  // Compare normalized EOLs because Monaco cannot retain the filesystem’s raw line endings.
  return content === cur ? content : normalizeLineEndings(content, eol)
}

/** A model without line breaks takes the ending of incoming text that has them, as a fresh load would. */
function adoptIncomingLineEnding(model: TextModel, content: string): void {
  const eol = model.getLineCount() > 1 ? null : detectLineEnding(content)
  if (eol !== null && model.getEOL() !== eol) {
    // Literal EndOfLineSequence values (LF = 0, CRLF = 1) keep this free of the Monaco runtime.
    model.setEOL(eol === '\r\n' ? 1 : 0)
  }
}

function applyModelEdit(
  ed: CodeEditor,
  model: TextModel,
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
    ed.pushUndoStop()
  }
  model.pushEditOperations([], [edit], () => null)
  if (withUndoStops) {
    ed.pushUndoStop()
  }
}

function replaceModelContent(
  ed: CodeEditor,
  model: TextModel,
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
  const viewState = mode !== 'read-only-live-tail' ? ed.saveViewState() : null
  applyModelEdit(ed, model, { range: fullRange, text: content }, mode, withUndoStops)
  if (viewState) {
    ed.restoreViewState(viewState)
  }
}

/** Reconcile retained models on remount: the React wrapper skips its initial value sync, hiding intervening external writes. */
export function syncContentOnMount(
  ed: CodeEditor,
  content: string,
  mode: MonacoMountSyncMode = 'undoable',
  currentContentSnapshot?: string
): boolean {
  const model = ed.getModel()
  if (!model) {
    return false
  }
  const cur = currentContentSnapshot ?? model.getValue()
  const keepBom = mode === 'reset-history' || mode === 'undoable-draft'
  const normalized = resolveModelTarget(model, content, keepBom, cur)
  const needsResetBom =
    mode === 'reset-history' &&
    normalized.charCodeAt(0) === 0xfeff &&
    model.getValue(undefined, true) !== encodeMonacoModelInitialContent(normalized, true)
  if (cur === normalized && !needsResetBom) {
    return false
  }
  // Avoid an undo stop on mount that would let Undo restore pre-remount text.
  replaceModelContent(ed, model, normalized, mode, false)
  return true
}

/** Sync mounted prop updates; callers filter their own emitted-content echoes first. */
export function syncContentUpdate(
  ed: CodeEditor,
  content: string,
  mode: MonacoContentSyncMode = 'undoable'
): void {
  const model = ed.getModel()
  if (!model) {
    return
  }
  const cur = model.getValue()
  const next = resolveModelTarget(model, content, mode === 'undoable-draft', cur)
  if (cur === next) {
    return
  }
  if (next.length > cur.length && next.startsWith(cur)) {
    // Append in place to preserve viewport, selection, find and tokenization state above the new text.
    const { endLineNumber: l, endColumn: c } = model.getFullModelRange()
    const range = { startLineNumber: l, startColumn: c, endLineNumber: l, endColumn: c }
    applyModelEdit(ed, model, { range, text: next.slice(cur.length) }, mode, true)
    return
  }
  replaceModelContent(ed, model, next, mode, true)
}

/** Reconcile a leading-U+FEFF string whose draft-vs-disk interpretation flipped without changing content. */
export function syncContentOnModeChange(
  ed: CodeEditor | null,
  modelKey: string,
  content: string,
  mode: MonacoContentSyncMode,
  prevModeRef: { current: MonacoContentSyncMode },
  canPush: () => boolean,
  lastSyncedContentRef: { current: string },
  isApplyingRef: { current: boolean }
): void {
  const prev = prevModeRef.current
  prevModeRef.current = mode
  if (prev === mode || content.charCodeAt(0) !== 0xfeff || !ed) {
    return
  }
  if (ed.getModel()?.uri.toString() !== modelKey || !canPush()) {
    return
  }
  beginProgrammaticContentSync(modelKey)
  isApplyingRef.current = true
  try {
    syncContentUpdate(ed, content, mode)
    lastSyncedContentRef.current = content
  } finally {
    isApplyingRef.current = false
    endProgrammaticContentSync(modelKey)
  }
}
