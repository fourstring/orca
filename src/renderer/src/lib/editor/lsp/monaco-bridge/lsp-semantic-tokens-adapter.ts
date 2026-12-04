import type * as Monaco from 'monaco-editor'
import {
  dispatchLspDocumentRequest,
  mapModelRangeToLsp,
  type LspAdapterRuntimeDeps
} from './lsp-adapter-request-dispatch'
import { setLspSemanticTokensActiveForModel } from './lsp-model-context-store'
import { isPlainRecord } from './lsp-monaco-protocol-codec'

export type LspProviderRefreshEvent = Monaco.IEvent<void>

function toUint32Array(value: unknown): Uint32Array | null {
  if (value instanceof Uint32Array) {
    return value
  }
  if (!Array.isArray(value)) {
    return null
  }
  const out = new Uint32Array(value.length)
  for (let i = 0; i < value.length; i += 1) {
    const num = value[i]
    out[i] = typeof num === 'number' && Number.isFinite(num) ? num >>> 0 : 0
  }
  return out
}

function convertSemanticTokensResult(
  result: unknown
): Monaco.languages.SemanticTokens | Monaco.languages.SemanticTokensEdits | null {
  if (!isPlainRecord(result)) {
    return null
  }
  const resultId = typeof result.resultId === 'string' ? result.resultId : undefined
  if (Array.isArray(result.edits)) {
    const edits: Monaco.languages.SemanticTokensEdit[] = []
    for (const rawEdit of result.edits) {
      if (
        !isPlainRecord(rawEdit) ||
        typeof rawEdit.start !== 'number' ||
        typeof rawEdit.deleteCount !== 'number'
      ) {
        continue
      }
      const data =
        rawEdit.data !== undefined ? (toUint32Array(rawEdit.data) ?? undefined) : undefined
      edits.push({
        start: rawEdit.start,
        deleteCount: rawEdit.deleteCount,
        ...(data ? { data } : {})
      })
    }
    return { ...(resultId ? { resultId } : {}), edits }
  }
  const data = toUint32Array(result.data)
  if (!data) {
    return null
  }
  return { ...(resultId ? { resultId } : {}), data }
}

export function createLspDocumentSemanticTokensProvider(
  deps: LspAdapterRuntimeDeps,
  options: {
    legend: Monaco.languages.SemanticTokensLegend
    supportsDelta: boolean
    onDidChange: LspProviderRefreshEvent
  }
): Monaco.languages.DocumentSemanticTokensProvider {
  const resultModelMap = new Map<string, string>()

  return {
    onDidChange: options.onDidChange,
    getLegend: () => options.legend,
    provideDocumentSemanticTokens: async (model, lastResultId, token) => {
      const modelContext = deps.resolveModelContext(model)
      if (!modelContext) {
        return null
      }
      const useDelta = options.supportsDelta && Boolean(lastResultId)
      const method = useDelta
        ? 'textDocument/semanticTokens/full/delta'
        : 'textDocument/semanticTokens/full'
      const lspParams = useDelta
        ? { textDocument: { uri: modelContext.documentUri }, previousResultId: lastResultId }
        : { textDocument: { uri: modelContext.documentUri } }
      const responses = await dispatchLspDocumentRequest(
        deps,
        modelContext,
        method,
        lspParams,
        token
      )
      for (const response of responses) {
        const converted = convertSemanticTokensResult(response.result)
        if (!converted) {
          continue
        }
        const modelUri = model.uri.toString()
        // Yield plugin lexical semantic decorations once real LSP semantic tokens land.
        setLspSemanticTokensActiveForModel(modelUri, true)
        if (converted.resultId) {
          resultModelMap.set(converted.resultId, modelUri)
        }
        return converted
      }
      return null
    },
    releaseDocumentSemanticTokens: (resultId) => {
      if (resultId) {
        resultModelMap.delete(resultId)
      }
    }
  }
}

export function createLspRangeSemanticTokensProvider(
  deps: LspAdapterRuntimeDeps,
  options: {
    legend: Monaco.languages.SemanticTokensLegend
    onDidChange: LspProviderRefreshEvent
  }
): Monaco.languages.DocumentRangeSemanticTokensProvider {
  return {
    onDidChange: options.onDidChange,
    getLegend: () => options.legend,
    provideDocumentRangeSemanticTokens: async (model, range, token) => {
      const modelContext = deps.resolveModelContext(model)
      if (!modelContext) {
        return null
      }
      const lspRange = mapModelRangeToLsp(modelContext, range)
      if (!lspRange) {
        return null
      }
      const responses = await dispatchLspDocumentRequest(
        deps,
        modelContext,
        'textDocument/semanticTokens/range',
        { textDocument: { uri: modelContext.documentUri }, range: lspRange },
        token
      )
      for (const response of responses) {
        if (!isPlainRecord(response.result)) {
          continue
        }
        const data = toUint32Array(response.result.data)
        if (!data) {
          continue
        }
        setLspSemanticTokensActiveForModel(model.uri.toString(), true)
        const resultId =
          typeof response.result.resultId === 'string' ? response.result.resultId : undefined
        return { ...(resultId ? { resultId } : {}), data }
      }
      return null
    }
  }
}
