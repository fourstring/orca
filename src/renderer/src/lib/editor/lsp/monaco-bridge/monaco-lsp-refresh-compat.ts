import type * as Monaco from 'monaco-editor'
import type { MonacoLspCapabilityRegistry } from './monaco-lsp-capability-registry'

type Editor = Monaco.editor.ICodeEditor
type Model = Monaco.editor.ITextModel

function inlayController(editor: Editor) {
  return editor.getContribution('editor.contrib.InlayHints')
}

export function invalidateInlayHints(editors: readonly Editor[], model: Model): void {
  let cacheCleared = false
  for (const editor of editors) {
    const attached = editor.getModel() === model
    if (!attached && cacheCleared) {
      continue
    }
    const controller = inlayController(editor)
    if (!controller) {
      continue
    }
    const cache = '_inlayHintsCache' in controller && controller._inlayHintsCache
    if (cache && typeof cache === 'object' && 'set' in cache && typeof cache.set === 'function') {
      cache.set(model, [])
      cacheCleared = true
    }
    if (
      attached &&
      '_removeAllDecorations' in controller &&
      typeof controller._removeAllDecorations === 'function'
    ) {
      controller._removeAllDecorations()
      if ('_update' in controller && typeof controller._update === 'function') {
        controller._update()
      }
    }
  }
}

export function scheduleInlayHints(editor: Editor): boolean {
  const controller = inlayController(editor)
  const store = controller && '_sessionDisposables' in controller && controller._sessionDisposables
  if (
    !store ||
    typeof store !== 'object' ||
    !('_toDispose' in store) ||
    !(store._toDispose instanceof Set)
  ) {
    return false
  }
  for (const item of store._toDispose) {
    if (typeof item?.isScheduled === 'function' && typeof item.schedule === 'function') {
      if (!item.isScheduled()) {
        item.schedule()
      }
      return true
    }
  }
  return false
}

type OccurrenceRequest = {
  cancel: () => void
  result: Promise<unknown>
}

type WordHighlighter = {
  computeWithModel: (model: Model, selection: Monaco.Selection, other: Model[]) => OccurrenceRequest
  _removeSingleDecorations: () => void
  decorations: { clear: () => void }
  _hasWordHighlights: { set: (active: boolean) => void }
  runDelayer: { completionPromise: Promise<unknown> | null }
  renderDecorations: () => void
  workerRequest: OccurrenceRequest | null
  workerRequestTokenId: number
  workerRequestCompleted: boolean
  workerRequestValue: unknown
  renderDecorationsTimer: ReturnType<typeof setTimeout> | undefined
  occurrencesHighlightEnablement: string
}

function supportsSingleModelRefresh(value: unknown): value is WordHighlighter {
  return (
    !!value &&
    typeof value === 'object' &&
    'computeWithModel' in value &&
    typeof value.computeWithModel === 'function' &&
    '_removeSingleDecorations' in value &&
    typeof value._removeSingleDecorations === 'function' &&
    'decorations' in value &&
    hasMethod(value.decorations, 'clear') &&
    '_hasWordHighlights' in value &&
    hasMethod(value._hasWordHighlights, 'set') &&
    'runDelayer' in value &&
    !!value.runDelayer &&
    typeof value.runDelayer === 'object' &&
    'completionPromise' in value.runDelayer &&
    'renderDecorations' in value &&
    typeof value.renderDecorations === 'function' &&
    'workerRequest' in value &&
    'workerRequestTokenId' in value &&
    typeof value.workerRequestTokenId === 'number' &&
    'workerRequestCompleted' in value &&
    'workerRequestValue' in value &&
    'renderDecorationsTimer' in value &&
    'occurrencesHighlightEnablement' in value
  )
}

function hasMethod(value: unknown, name: string): boolean {
  return !!value && typeof value === 'object' && typeof Reflect.get(value, name) === 'function'
}

function wordHighlighter(editor: Editor): WordHighlighter | null {
  const contribution = editor.getContribution('editor.contrib.wordHighlighter')
  const value = contribution && 'wordHighlighter' in contribution && contribution.wordHighlighter
  return supportsSingleModelRefresh(value) ? value : null
}

function cancelPrevious(highlighter: WordHighlighter): void {
  highlighter.workerRequestTokenId++
  clearTimeout(highlighter.renderDecorationsTimer)
  highlighter.renderDecorationsTimer = undefined
  const previous = highlighter.workerRequest
  highlighter.workerRequest = null
  highlighter.workerRequestCompleted = true
  previous?.cancel()
}

export function clearModelSymbols(
  editors: readonly Editor[],
  model: Model,
  invalidate: boolean
): void {
  for (const editor of editors) {
    if (editor.getModel() !== model) {
      continue
    }
    const highlighter = wordHighlighter(editor)
    if (!highlighter) {
      continue
    }
    if (invalidate) {
      cancelPrevious(highlighter)
    }
    highlighter._removeSingleDecorations()
    highlighter.decorations.clear()
    highlighter._hasWordHighlights.set(false)
  }
}

export function refreshTargetEditors(
  registry: MonacoLspCapabilityRegistry,
  models: ReadonlyMap<Model, { inlay: boolean; highlights: boolean }>,
  refreshInlay: () => void
): void {
  const getEditors = () => registry.monaco.editor.getEditors()
  const editors = getEditors()
  let needsEvent = !editors.length && [...models.values()].some((refresh) => refresh.inlay)
  let requestedHighlights = false
  for (const editor of editors) {
    const model = editor.getModel()
    const refresh = model && models.get(model)
    if (refresh?.inlay) {
      needsEvent = !scheduleInlayHints(editor) || needsEvent
    }
    if (!requestedHighlights && model && refresh?.highlights && editor.hasTextFocus()) {
      requestedHighlights = true
      const context = registry.resolveModelLspContext(model)
      if (context) {
        void refreshFocusedSymbol(editor, model, context.requestSignal, getEditors)
      }
    }
  }
  if (needsEvent) {
    refreshInlay()
  }
}

async function refreshFocusedSymbol(
  editor: Editor,
  model: Model,
  signal: AbortSignal | undefined,
  getEditors: () => readonly Editor[]
): Promise<void> {
  const selection = editor.getSelection()
  if (
    !editor.hasTextFocus() ||
    !selection ||
    selection.startLineNumber !== selection.endLineNumber ||
    signal?.aborted
  ) {
    return
  }
  const word = model.getWordAtPosition(selection.getStartPosition())
  if (!word || word.startColumn > selection.startColumn || word.endColumn < selection.endColumn) {
    return
  }
  const highlighter = wordHighlighter(editor)
  if (!highlighter || highlighter.occurrencesHighlightEnablement === 'off') {
    return
  }
  const version = model.getVersionId()
  const stillSelected = (): boolean =>
    !signal?.aborted &&
    !model.isDisposed() &&
    editor.getModel() === model &&
    editor.hasTextFocus() &&
    model.getVersionId() === version &&
    editor.getSelection()?.equalsSelection(selection) === true &&
    highlighter.occurrencesHighlightEnablement !== 'off' &&
    wordHighlighter(editor) === highlighter &&
    !highlighter.runDelayer.completionPromise
  const pending = highlighter.runDelayer.completionPromise
  if (pending) {
    const before = highlighter.workerRequestTokenId
    await pending.catch(() => undefined)
    if (before !== highlighter.workerRequestTokenId || !stillSelected()) {
      return
    }
  }
  for (const sibling of getEditors()) {
    if (sibling !== editor && sibling.getModel() === model) {
      const other = wordHighlighter(sibling)
      if (other && !other.runDelayer.completionPromise) {
        cancelPrevious(other)
      }
    }
  }
  cancelPrevious(highlighter)
  const requestId = highlighter.workerRequestTokenId
  const request = highlighter.computeWithModel(model, selection, [])
  highlighter.workerRequest = request
  highlighter.workerRequestCompleted = false
  const ownsRequest = (): boolean =>
    highlighter.workerRequestTokenId === requestId && highlighter.workerRequest === request
  const cancel = (): void => request.cancel()
  const selectionChange = editor.onDidChangeCursorSelection(cancel)
  const blur = editor.onDidBlurEditorText(cancel)
  const modelChange = editor.onDidChangeModel(cancel)
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    const result = await request.result.catch(() => null)
    if (!result || !ownsRequest() || !stillSelected()) {
      return
    }
    clearModelSymbols(getEditors(), model, false)
    if (!ownsRequest() || !stillSelected()) {
      return
    }
    highlighter.workerRequestCompleted = true
    highlighter.workerRequestValue = result
    highlighter.renderDecorations()
  } finally {
    signal?.removeEventListener('abort', cancel)
    selectionChange.dispose()
    blur.dispose()
    modelChange.dispose()
    if (ownsRequest()) {
      highlighter.workerRequestCompleted = true
      highlighter.workerRequest = null
    }
  }
}
