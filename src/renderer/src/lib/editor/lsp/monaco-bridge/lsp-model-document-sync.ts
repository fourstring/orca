import type * as Monaco from 'monaco-editor'
import type { LspTextDocumentContentChangeEvent } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { getLspDocumentSyncArbiter } from '../document-sync/lsp-document-sync-arbiter'
import { LspDocumentPublisher } from '../document-sync/lsp-publish-document'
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
  const publisher = new LspDocumentPublisher(client, params.context.route)
  const { leaseGeneration } = publisher

  const liveContext: LspModelContext = {
    ...params.context,
    monacoLanguageId: model.getLanguageId(),
    getLeaseGeneration: () => leaseGeneration,
    getSyncedVersion: () => model.getVersionId()
  }

  let disposed = false
  const unregisterContext = registry.registerModelContext(modelUri, liveContext)
  const scope = buildScopeFields(liveContext)

  void client.ensureEventStream(liveContext.route).catch(() => undefined)
  void client.ensureSession(liveContext.route, scope).catch(() => undefined)

  const initialVersion = model.getVersionId()
  const getText = (): string => model.getValue()
  publisher.publish(
    {
      ...scope,
      documentUri: liveContext.documentUri,
      syncKind: 'open',
      version: initialVersion,
      text: model.getValue()
    },
    getText
  )

  const contentSub = model.onDidChangeContent((event) => {
    if (disposed || model.isDisposed()) {
      return
    }
    const contentChanges: LspTextDocumentContentChangeEvent[] = event.changes.map((change) => ({
      range: monacoRangeToLsp(change.range),
      rangeLength: change.rangeLength,
      text: change.text
    }))
    const version = model.getVersionId()
    publisher.publish(
      {
        ...scope,
        documentUri: liveContext.documentUri,
        syncKind: 'change',
        version,
        contentChanges
      },
      getText
    )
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
    publisher.dispose()
    contentSub.dispose()
    languageSub.dispose()
    willDisposeSub.dispose()
    const version = model.isDisposed() ? undefined : model.getVersionId()
    void client
      .syncDocument(
        liveContext.route,
        {
          ...scope,
          documentUri: liveContext.documentUri,
          syncKind: 'close',
          ...(version !== undefined ? { version } : {})
        },
        { leaseGeneration }
      )
      .catch(() => undefined)
    unregisterContext()
  }

  const willDisposeSub = model.onWillDispose(dispose)

  return {
    notifySave: (text?: string) => {
      if (disposed || model.isDisposed()) {
        return
      }
      void client
        .syncDocument(
          liveContext.route,
          {
            ...scope,
            documentUri: liveContext.documentUri,
            syncKind: 'save',
            version: model.getVersionId(),
            ...(text !== undefined ? { text } : { text: model.getValue() })
          },
          { leaseGeneration }
        )
        .catch(() => undefined)
    },
    dispose
  }
}
