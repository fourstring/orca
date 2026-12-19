import type * as Monaco from 'monaco-editor'
import type { LspTextDocumentContentChangeEvent } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { getLspDocumentSyncArbiter } from '../document-sync/lsp-document-sync-arbiter'
import type { LspModelContext } from './lsp-model-context-store'
import { monacoRangeToLsp } from './lsp-monaco-protocol-codec'
import {
  getMonacoLspCapabilityRegistry,
  type MonacoLspCapabilityRegistry
} from './monaco-lsp-capability-registry'

export type LspModelDocumentAttachment = {
  notifySave: (text?: string) => void
  dispose: () => void
}

function buildScopeFields(context: LspModelContext): {
  worktree?: string
  folderPath?: string
  filePath: string
  languageId: string
  isShadowDocument?: boolean
} {
  return {
    ...(context.worktree ? { worktree: context.worktree } : {}),
    ...(context.folderPath ? { folderPath: context.folderPath } : {}),
    filePath: context.filePath,
    languageId: context.languageId,
    ...(context.isShadowDocument ? { isShadowDocument: true } : {})
  }
}

export function attachMonacoModelToLsp(params: {
  model: Monaco.editor.ITextModel
  context: LspModelContext
  registry?: MonacoLspCapabilityRegistry
}): LspModelDocumentAttachment {
  const { model } = params
  const registry = params.registry ?? getMonacoLspCapabilityRegistry()
  if (!params.context.isShadowDocument) {
    return getLspDocumentSyncArbiter(registry).attachModeAModel({
      model,
      context: params.context
    })
  }
  const client = registry.client
  const modelUri = model.uri.toString()

  const liveContext: LspModelContext = {
    ...params.context,
    monacoLanguageId: model.getLanguageId()
  }

  let disposed = false
  let opened = false
  const unregisterContext = registry.registerModelContext(modelUri, liveContext)
  const scope = buildScopeFields(liveContext)

  void client.ensureEventStream(liveContext.route).catch(() => undefined)
  void client
    .ensureSession(liveContext.route, scope)
    .then(() => {
      if (!disposed && !model.isDisposed()) {
        registry.reconcileCapabilities()
        void registry.pullDiagnosticsForModel(model)
      }
    })
    .catch(() => undefined)

  opened = true
  void client
    .syncDocument(
      liveContext.route,
      {
        ...scope,
        documentUri: liveContext.documentUri,
        syncKind: 'open',
        version: model.getVersionId(),
        text: model.getValue()
      },
      { getText: () => (model.isDisposed() ? '' : model.getValue()) }
    )
    .catch(() => undefined)

  const contentSub = model.onDidChangeContent((event) => {
    if (disposed || model.isDisposed()) {
      return
    }
    const contentChanges: LspTextDocumentContentChangeEvent[] = event.changes.map((change) => ({
      range: monacoRangeToLsp(change.range),
      rangeLength: change.rangeLength,
      text: change.text
    }))
    void client
      .syncDocument(
        liveContext.route,
        {
          ...scope,
          documentUri: liveContext.documentUri,
          syncKind: 'change',
          version: model.getVersionId(),
          contentChanges
        },
        { getText: () => (model.isDisposed() ? '' : model.getValue()) }
      )
      .then(() => {
        if (!disposed && !model.isDisposed()) {
          void registry.pullDiagnosticsForModel(model)
        }
      })
      .catch(() => undefined)
  })

  const languageSub = model.onDidChangeLanguage((event) => {
    if (disposed) {
      return
    }
    liveContext.monacoLanguageId = event.newLanguage
    registry.reconcileCapabilities()
  })

  const dispose = (): void => {
    if (disposed) {
      return
    }
    disposed = true
    contentSub.dispose()
    languageSub.dispose()
    willDisposeSub.dispose()
    if (opened) {
      opened = false
      const version = model.isDisposed() ? undefined : model.getVersionId()
      void client
        .syncDocument(liveContext.route, {
          ...scope,
          documentUri: liveContext.documentUri,
          syncKind: 'close',
          ...(version !== undefined ? { version } : {})
        })
        .catch(() => undefined)
    }
    unregisterContext()
  }

  const willDisposeSub = model.onWillDispose(dispose)

  return {
    notifySave: (text?: string) => {
      if (disposed || model.isDisposed()) {
        return
      }
      void client
        .syncDocument(liveContext.route, {
          ...scope,
          documentUri: liveContext.documentUri,
          syncKind: 'save',
          version: model.getVersionId(),
          ...(text !== undefined ? { text } : { text: model.getValue() })
        })
        .catch(() => undefined)
    },
    dispose
  }
}
