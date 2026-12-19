import type * as Monaco from 'monaco-editor'
import {
  dispatchLspDocumentRequest,
  mapLspRangeToModel,
  mapModelPositionToLsp,
  mapModelRangeToLsp,
  type LspAdapterRuntimeDeps
} from './lsp-adapter-request-dispatch'
import type { LspModelContext } from './lsp-model-context-store'
import { isPlainRecord, isValidLspRange, lspTextEditToMonaco } from './lsp-monaco-protocol-codec'
import {
  buildMonacoWorkspaceEditOrCustom,
  parseLspWorkspaceEdit
} from './lsp-workspace-edit-bridge'

function lspSymbolKindToMonaco(kind: unknown): Monaco.languages.SymbolKind {
  const numeric = typeof kind === 'number' && kind >= 1 && kind <= 26 ? kind - 1 : 12
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: LSP SymbolKind 1..26 minus 1 (and fallback 12 Variable) map 1:1 to Monaco SymbolKind
  return numeric as Monaco.languages.SymbolKind
}

function lspSymbolTagsToMonaco(tags: unknown, deprecated: unknown): Monaco.languages.SymbolTag[] {
  if (deprecated === true || (Array.isArray(tags) && tags.includes(1))) {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: 1 is Monaco SymbolTag.Deprecated
    return [1 as Monaco.languages.SymbolTag]
  }
  return []
}

function convertDocumentSymbol(
  raw: unknown,
  context: LspModelContext
): Monaco.languages.DocumentSymbol | null {
  if (!isPlainRecord(raw) || typeof raw.name !== 'string') {
    return null
  }
  if (isValidLspRange(raw.range) && isValidLspRange(raw.selectionRange)) {
    const range = mapLspRangeToModel(context, raw.range)
    const selectionRange = mapLspRangeToModel(context, raw.selectionRange)
    if (!range || !selectionRange) {
      return null
    }
    const children = Array.isArray(raw.children)
      ? raw.children
          .map((child) => convertDocumentSymbol(child, context))
          .filter((child): child is Monaco.languages.DocumentSymbol => child !== null)
      : undefined
    return {
      name: raw.name,
      detail: typeof raw.detail === 'string' ? raw.detail : '',
      kind: lspSymbolKindToMonaco(raw.kind),
      tags: lspSymbolTagsToMonaco(raw.tags, raw.deprecated),
      range,
      selectionRange,
      ...(children && children.length > 0 ? { children } : {})
    }
  }
  if (isPlainRecord(raw.location) && isValidLspRange(raw.location.range)) {
    const range = mapLspRangeToModel(context, raw.location.range)
    if (!range) {
      return null
    }
    return {
      name: raw.name,
      detail: '',
      containerName: typeof raw.containerName === 'string' ? raw.containerName : undefined,
      kind: lspSymbolKindToMonaco(raw.kind),
      tags: lspSymbolTagsToMonaco(raw.tags, raw.deprecated),
      range,
      selectionRange: range
    }
  }
  return null
}

export function createLspDocumentSymbolProvider(
  deps: LspAdapterRuntimeDeps
): Monaco.languages.DocumentSymbolProvider {
  return {
    provideDocumentSymbols: async (model, token) => {
      const modelContext = deps.resolveModelContext(model)
      if (!modelContext) {
        return null
      }
      const responses = await dispatchLspDocumentRequest(
        deps,
        modelContext,
        'textDocument/documentSymbol',
        { textDocument: { uri: modelContext.documentUri } },
        token
      )
      for (const response of responses) {
        if (!Array.isArray(response.result)) {
          continue
        }
        const symbols = response.result
          .map((item) => convertDocumentSymbol(item, modelContext))
          .filter((sym): sym is Monaco.languages.DocumentSymbol => sym !== null)
        if (symbols.length > 0) {
          return symbols
        }
      }
      return null
    }
  }
}

export function createLspRenameProvider(
  deps: LspAdapterRuntimeDeps,
  options: { prepareProvider: boolean }
): Monaco.languages.RenameProvider {
  const provider: Monaco.languages.RenameProvider = {
    provideRenameEdits: async (model, position, newName, token) => {
      const modelContext = deps.resolveModelContext(model)
      if (!modelContext || modelContext.isShadowDocument) {
        return null
      }
      const lspPosition = mapModelPositionToLsp(modelContext, position)
      if (!lspPosition) {
        return null
      }
      const responses = await dispatchLspDocumentRequest(
        deps,
        modelContext,
        'textDocument/rename',
        { textDocument: { uri: modelContext.documentUri }, position: lspPosition, newName },
        token
      )
      for (const response of responses) {
        const parsed = parseLspWorkspaceEdit(response.result)
        if (parsed) {
          return buildMonacoWorkspaceEditOrCustom(
            deps,
            model,
            modelContext,
            parsed,
            `Rename to ${newName}`
          )
        }
      }
      return null
    }
  }

  if (options.prepareProvider) {
    provider.resolveRenameLocation = async (model, position, token) => {
      const modelContext = deps.resolveModelContext(model)
      if (!modelContext || modelContext.isShadowDocument) {
        return null
      }
      const lspPosition = mapModelPositionToLsp(modelContext, position)
      if (!lspPosition) {
        return null
      }
      const responses = await dispatchLspDocumentRequest(
        deps,
        modelContext,
        'textDocument/prepareRename',
        { textDocument: { uri: modelContext.documentUri }, position: lspPosition },
        token
      )
      for (const response of responses) {
        const result = response.result
        if (isValidLspRange(result)) {
          const range = mapLspRangeToModel(modelContext, result)
          if (range) {
            return { range, text: model.getValueInRange(range) }
          }
        } else if (isPlainRecord(result) && isValidLspRange(result.range)) {
          const range = mapLspRangeToModel(modelContext, result.range)
          if (range) {
            return {
              range,
              text:
                typeof result.placeholder === 'string'
                  ? result.placeholder
                  : model.getValueInRange(range)
            }
          }
        } else if (isPlainRecord(result) && result.defaultBehavior === true) {
          const word = model.getWordAtPosition(position)
          if (word) {
            return {
              range: {
                startLineNumber: position.lineNumber,
                endLineNumber: position.lineNumber,
                startColumn: word.startColumn,
                endColumn: word.endColumn
              },
              text: word.word
            }
          }
        }
      }
      return null
    }
  }

  return provider
}

function convertFormattingEdits(
  result: unknown,
  context: LspModelContext
): Monaco.languages.TextEdit[] {
  if (!Array.isArray(result)) {
    return []
  }
  const edits: Monaco.languages.TextEdit[] = []
  for (const rawEdit of result) {
    if (!isPlainRecord(rawEdit) || !isValidLspRange(rawEdit.range)) {
      continue
    }
    const mappedRange = mapLspRangeToModel(context, rawEdit.range)
    const converted = lspTextEditToMonaco(rawEdit)
    if (mappedRange && converted) {
      edits.push({ range: mappedRange, text: converted.text })
    }
  }
  return edits
}

export function createLspDocumentFormattingProvider(
  deps: LspAdapterRuntimeDeps
): Monaco.languages.DocumentFormattingEditProvider {
  return {
    provideDocumentFormattingEdits: async (model, options, token) => {
      const modelContext = deps.resolveModelContext(model)
      if (!modelContext) {
        return null
      }
      const responses = await dispatchLspDocumentRequest(
        deps,
        modelContext,
        'textDocument/formatting',
        {
          textDocument: { uri: modelContext.documentUri },
          options: { tabSize: options.tabSize, insertSpaces: options.insertSpaces }
        },
        token
      )
      for (const response of responses) {
        const edits = convertFormattingEdits(response.result, modelContext)
        if (edits.length > 0) {
          return edits
        }
      }
      return null
    }
  }
}

export function createLspDocumentRangeFormattingProvider(
  deps: LspAdapterRuntimeDeps
): Monaco.languages.DocumentRangeFormattingEditProvider {
  return {
    provideDocumentRangeFormattingEdits: async (model, range, options, token) => {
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
        'textDocument/rangeFormatting',
        {
          textDocument: { uri: modelContext.documentUri },
          range: lspRange,
          options: { tabSize: options.tabSize, insertSpaces: options.insertSpaces }
        },
        token
      )
      for (const response of responses) {
        const edits = convertFormattingEdits(response.result, modelContext)
        if (edits.length > 0) {
          return edits
        }
      }
      return null
    }
  }
}
