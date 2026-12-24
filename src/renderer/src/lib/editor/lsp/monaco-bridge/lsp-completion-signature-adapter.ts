import type * as Monaco from 'monaco-editor'
import {
  dispatchLspDocumentRequest,
  mapLspRangeToModel,
  mapModelPositionToLsp,
  type LspAdapterRuntimeDeps
} from './lsp-adapter-request-dispatch'
import type { LspModelContext } from './lsp-model-context-store'
import {
  isPlainRecord,
  isValidLspRange,
  lspMarkupToMonacoMarkdown,
  lspTextEditToMonaco
} from './lsp-monaco-protocol-codec'
export { createLspSignatureHelpProvider } from './lsp-signature-help-adapter'

type CompletionResolutionPayload = {
  isCurrent: () => boolean
  serverId: string
  context: LspModelContext
  rawItem: Record<string, unknown>
}

const COMPLETION_KIND_MAP: Record<number, number> = {
  1: 18,
  2: 0,
  3: 1,
  4: 2,
  5: 3,
  6: 4,
  7: 5,
  8: 7,
  9: 8,
  10: 9,
  11: 12,
  12: 13,
  13: 15,
  14: 17,
  15: 28,
  16: 19,
  17: 20,
  18: 21,
  19: 23,
  20: 16,
  21: 14,
  22: 6,
  23: 10,
  24: 11,
  25: 24
}

export function lspCompletionKindToMonaco(kind: unknown): Monaco.languages.CompletionItemKind {
  const numeric =
    typeof kind === 'number' && Object.hasOwn(COMPLETION_KIND_MAP, kind)
      ? COMPLETION_KIND_MAP[kind]
      : 18
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: COMPLETION_KIND_MAP values and fallback 18 (Text) are valid Monaco CompletionItemKind enum members
  return numeric as Monaco.languages.CompletionItemKind
}

function convertCompletionRange(
  textEdit: unknown,
  context: LspModelContext,
  fallbackRange: Monaco.IRange
): { range: Monaco.IRange | Monaco.languages.CompletionItemRanges; insertText?: string } {
  if (!isPlainRecord(textEdit) || typeof textEdit.newText !== 'string') {
    return { range: fallbackRange }
  }
  if (isValidLspRange(textEdit.insert) && isValidLspRange(textEdit.replace)) {
    const insert = mapLspRangeToModel(context, textEdit.insert)
    const replace = mapLspRangeToModel(context, textEdit.replace)
    if (insert && replace) {
      return { range: { insert, replace }, insertText: textEdit.newText }
    }
  }
  if (isValidLspRange(textEdit.range)) {
    const range = mapLspRangeToModel(context, textEdit.range)
    if (range) {
      return { range, insertText: textEdit.newText }
    }
  }
  return { range: fallbackRange }
}

function convertAdditionalEdits(
  rawEdits: unknown,
  context: LspModelContext
): Monaco.editor.ISingleEditOperation[] | undefined {
  if (!Array.isArray(rawEdits) || rawEdits.length === 0) {
    return undefined
  }
  const edits: Monaco.editor.ISingleEditOperation[] = []
  for (const rawEdit of rawEdits) {
    if (!isPlainRecord(rawEdit) || !isValidLspRange(rawEdit.range)) {
      continue
    }
    const mappedRange = mapLspRangeToModel(context, rawEdit.range)
    const converted = lspTextEditToMonaco(rawEdit)
    if (mappedRange && converted) {
      edits.push({ range: mappedRange, text: converted.text })
    }
  }
  return edits.length > 0 ? edits : undefined
}

function convertCompletionLabel(
  raw: Record<string, unknown>
): string | Monaco.languages.CompletionItemLabel {
  const baseLabel = typeof raw.label === 'string' ? raw.label : ''
  if (isPlainRecord(raw.labelDetails)) {
    const detail = typeof raw.labelDetails.detail === 'string' ? raw.labelDetails.detail : undefined
    const description =
      typeof raw.labelDetails.description === 'string' ? raw.labelDetails.description : undefined
    if (detail !== undefined || description !== undefined) {
      return { label: baseLabel, detail, description }
    }
  }
  return baseLabel
}

function convertCompletionItem(
  raw: Record<string, unknown>,
  context: LspModelContext,
  fallbackRange: Monaco.IRange
): Monaco.languages.CompletionItem {
  const label = convertCompletionLabel(raw)
  const labelText = typeof label === 'string' ? label : label.label
  const { range, insertText: editInsertText } = convertCompletionRange(
    raw.textEdit,
    context,
    fallbackRange
  )
  const insertText =
    editInsertText ?? (typeof raw.insertText === 'string' ? raw.insertText : labelText)
  const isSnippet = raw.insertTextFormat === 2
  const documentation = lspMarkupToMonacoMarkdown(raw.documentation)
  const additionalTextEdits = convertAdditionalEdits(raw.additionalTextEdits, context)
  const deprecated = raw.deprecated === true || (Array.isArray(raw.tags) && raw.tags.includes(1))

  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: 4 is Monaco CompletionItemInsertTextRule.InsertAsSnippet
  const snippetRule = 4 as Monaco.languages.CompletionItemInsertTextRule
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: 1 is Monaco CompletionItemTag.Deprecated
  const deprecatedTag = 1 as Monaco.languages.CompletionItemTag

  return {
    label,
    kind: lspCompletionKindToMonaco(raw.kind),
    insertText,
    range,
    ...(isSnippet ? { insertTextRules: snippetRule } : {}),
    ...(typeof raw.detail === 'string' ? { detail: raw.detail } : {}),
    ...(documentation ? { documentation } : {}),
    ...(typeof raw.sortText === 'string' ? { sortText: raw.sortText } : {}),
    ...(typeof raw.filterText === 'string' ? { filterText: raw.filterText } : {}),
    ...(raw.preselect === true ? { preselect: true } : {}),
    ...(Array.isArray(raw.commitCharacters)
      ? {
          commitCharacters: raw.commitCharacters.filter(
            (ch): ch is string => typeof ch === 'string'
          )
        }
      : {}),
    ...(additionalTextEdits ? { additionalTextEdits } : {}),
    ...(deprecated ? { tags: [deprecatedTag] } : {})
  }
}

export function createLspCompletionProvider(
  deps: LspAdapterRuntimeDeps,
  options: { triggerCharacters: string[]; resolveProvider: boolean }
): Monaco.languages.CompletionItemProvider {
  const resolutionMap = new WeakMap<Monaco.languages.CompletionItem, CompletionResolutionPayload>()

  const provider: Monaco.languages.CompletionItemProvider = {
    ...(options.triggerCharacters.length > 0
      ? { triggerCharacters: options.triggerCharacters }
      : {}),
    provideCompletionItems: async (model, position, context, token) => {
      const modelContext = deps.resolveModelContext(model)
      if (!modelContext) {
        return null
      }
      const lspPosition = mapModelPositionToLsp(modelContext, position)
      if (!lspPosition) {
        return null
      }
      const responses = await dispatchLspDocumentRequest(
        deps,
        modelContext,
        'textDocument/completion',
        {
          textDocument: { uri: modelContext.documentUri },
          position: lspPosition,
          context: {
            triggerKind: context.triggerKind + 1,
            ...(context.triggerCharacter ? { triggerCharacter: context.triggerCharacter } : {})
          }
        },
        token
      )
      if (responses.length === 0) {
        return null
      }
      const word = model.getWordUntilPosition(position)
      const fallbackRange: Monaco.IRange = {
        startLineNumber: position.lineNumber,
        endLineNumber: position.lineNumber,
        startColumn: word.startColumn,
        endColumn: word.endColumn
      }
      const suggestions: Monaco.languages.CompletionItem[] = []
      let incomplete = false
      for (const response of responses) {
        const result = response.result
        const rawItems = Array.isArray(result)
          ? result
          : isPlainRecord(result) && Array.isArray(result.items)
            ? result.items
            : []
        if (isPlainRecord(result) && result.isIncomplete === true) {
          incomplete = true
        }
        for (const rawItem of rawItems) {
          if (!isPlainRecord(rawItem) || typeof rawItem.label !== 'string') {
            continue
          }
          const item = convertCompletionItem(rawItem, modelContext, fallbackRange)
          resolutionMap.set(item, {
            isCurrent: response.isCurrent,
            serverId: response.serverId,
            context: modelContext,
            rawItem
          })
          suggestions.push(item)
        }
      }
      return { suggestions, incomplete }
    }
  }

  if (options.resolveProvider) {
    provider.resolveCompletionItem = async (item, token) => {
      const meta = resolutionMap.get(item)
      if (!meta) {
        return item
      }
      const responses = await dispatchLspDocumentRequest(
        deps,
        meta.context,
        'completionItem/resolve',
        meta.rawItem,
        token,
        { serverId: meta.serverId, isCurrent: meta.isCurrent }
      )
      const resolved = responses[0]?.result
      if (!isPlainRecord(resolved)) {
        return item
      }
      const documentation = lspMarkupToMonacoMarkdown(resolved.documentation)
      const additionalTextEdits = convertAdditionalEdits(resolved.additionalTextEdits, meta.context)
      return {
        ...item,
        ...(typeof resolved.detail === 'string' ? { detail: resolved.detail } : {}),
        ...(documentation ? { documentation } : {}),
        ...(additionalTextEdits ? { additionalTextEdits } : {})
      }
    }
  }

  return provider
}
