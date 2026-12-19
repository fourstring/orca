import type * as Monaco from 'monaco-editor'

export type MonacoResolvedTextEditorModel = {
  readonly textEditorModel: Monaco.editor.ITextModel
  readonly onWillDispose: (listener: () => void) => Monaco.IDisposable
  isReadonly: () => boolean
  isDisposed: () => boolean
  load: () => Promise<MonacoResolvedTextEditorModel>
  dispose: () => void
}

export type MonacoTextModelReference = {
  readonly object: MonacoResolvedTextEditorModel
  dispose: () => void
}

export type PeekModelHostApi = {
  editor: Pick<typeof Monaco.editor, 'getModel' | 'createModel' | 'getEditors'>
}

function isNonPeekEditor(editor: Monaco.editor.ICodeEditor): boolean {
  if ('isSimpleWidget' in editor && editor.isSimpleWidget === true) {
    return false
  }
  const domNode = typeof editor.getDomNode === 'function' ? editor.getDomNode() : null
  if (domNode && typeof domNode.closest === 'function') {
    if (domNode.closest('.peekview-widget, .reference-zone-widget') !== null) {
      return false
    }
  }
  return true
}

export function isModelAttachedToNonPeekEditor(
  monaco: PeekModelHostApi,
  model: Monaco.editor.ITextModel
): boolean {
  if (typeof monaco.editor.getEditors !== 'function') {
    return false
  }
  for (const editor of monaco.editor.getEditors()) {
    if (editor.getModel() === model && isNonPeekEditor(editor)) {
      return true
    }
  }
  return false
}

export function createTextEditorModelWrapper(
  model: Monaco.editor.ITextModel,
  readOnly: boolean
): MonacoResolvedTextEditorModel {
  let disposed = false
  const listeners = new Set<() => void>()
  const modelDisposeSub =
    typeof model.onWillDispose === 'function'
      ? model.onWillDispose(() => {
          if (!disposed) {
            disposed = true
            for (const listener of Array.from(listeners)) {
              listener()
            }
            listeners.clear()
          }
        })
      : null

  const wrapper: MonacoResolvedTextEditorModel = {
    get textEditorModel() {
      return model
    },
    onWillDispose: (listener) => {
      listeners.add(listener)
      return {
        dispose: () => {
          listeners.delete(listener)
        }
      }
    },
    isReadonly: () => readOnly,
    isDisposed: () => disposed || model.isDisposed(),
    load: () => Promise.resolve(wrapper),
    dispose: () => {
      if (disposed) {
        return
      }
      disposed = true
      modelDisposeSub?.dispose()
      for (const listener of Array.from(listeners)) {
        listener()
      }
      listeners.clear()
    }
  }
  return wrapper
}

export function createImmortalModelReference(
  model: Monaco.editor.ITextModel
): MonacoTextModelReference {
  return {
    object: createTextEditorModelWrapper(model, false),
    dispose: () => {}
  }
}
