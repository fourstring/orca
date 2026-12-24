import type * as Monaco from 'monaco-editor'
import type { LspRange } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  dispatchLspDocumentRequest,
  mapModelRangeToLsp,
  type LspAdapterRuntimeDeps
} from './lsp-adapter-request-dispatch'
import { buildLanguageCapabilityProfile } from './lsp-capability-matcher'
import { setLspSemanticTokensActiveForModel, type LspModelContext } from './lsp-model-context-store'
import { isPlainRecord } from './lsp-monaco-protocol-codec'

export type LspProviderRefreshEvent = Monaco.IEvent<void>

function hasActiveSemanticTokensSupport(
  deps: LspAdapterRuntimeDeps,
  context: LspModelContext
): boolean {
  const sessions = deps.client.getSessionsForScope({
    route: context.route,
    filePath: context.filePath,
    skipProjectRootContainment: context.isShadowDocument,
    languageId: context.languageId
  })
  const profile = buildLanguageCapabilityProfile(sessions, context.languageId, context.filePath)
  return profile.semanticTokens.full || profile.semanticTokens.range
}

type DecodedSemanticToken = {
  line: number
  character: number
  length: number
  tokenType: number
  tokenModifiers: number
}

function projectSemanticTokensData(
  data: Uint32Array,
  model: Monaco.editor.ITextModel,
  mapRangeFromLsp: (range: LspRange) => Monaco.IRange | null
): Uint32Array {
  const lineCount = model.getLineCount()
  const projected: DecodedSemanticToken[] = []
  let lspLine = 0
  let lspChar = 0

  for (let i = 0; i + 4 < data.length; i += 5) {
    const deltaLine = data[i]!
    const deltaChar = data[i + 1]!
    const length = data[i + 2]!
    const tokenType = data[i + 3]!
    const tokenModifiers = data[i + 4]!

    lspLine += deltaLine
    lspChar = deltaLine === 0 ? lspChar + deltaChar : deltaChar
    if (length === 0) {
      continue
    }

    const mapped = mapRangeFromLsp({
      start: { line: lspLine, character: lspChar },
      end: { line: lspLine, character: lspChar + length }
    })
    if (
      !mapped ||
      mapped.startLineNumber !== mapped.endLineNumber ||
      mapped.startLineNumber < 1 ||
      mapped.startLineNumber > lineCount
    ) {
      continue
    }
    const mappedLength = mapped.endColumn - mapped.startColumn
    const origChar = mapped.startColumn - 1
    if (
      mappedLength !== length ||
      origChar < 0 ||
      origChar + mappedLength > model.getLineLength(mapped.startLineNumber)
    ) {
      continue
    }

    projected.push({
      line: mapped.startLineNumber - 1,
      character: origChar,
      length: mappedLength,
      tokenType,
      tokenModifiers
    })
  }

  if (projected.length === 0) {
    return new Uint32Array(0)
  }

  projected.sort((a, b) => (a.line !== b.line ? a.line - b.line : a.character - b.character))

  const encoded: number[] = []
  let prevLine = 0
  let prevChar = 0
  let prevEndChar = 0
  let hasPrev = false

  for (const token of projected) {
    if (hasPrev && token.line === prevLine && token.character < prevEndChar) {
      continue
    }
    const deltaLine = hasPrev ? token.line - prevLine : token.line
    const deltaChar = hasPrev && deltaLine === 0 ? token.character - prevChar : token.character
    encoded.push(deltaLine, deltaChar, token.length, token.tokenType, token.tokenModifiers)
    prevLine = token.line
    prevChar = token.character
    prevEndChar = token.character + token.length
    hasPrev = true
  }

  return new Uint32Array(encoded)
}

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
  const previousResults = new WeakMap<
    Monaco.editor.ITextModel,
    { id: string; serverId: string; isCurrent: () => boolean }
  >()

  return {
    onDidChange: options.onDidChange,
    getLegend: () => options.legend,
    provideDocumentSemanticTokens: async (model, lastResultId, token) => {
      const modelContext = deps.resolveModelContext(model)
      if (!modelContext) {
        return null
      }
      // Shadow docs close after idle TTL and hunk-mapped diffs shift without edits; skip delta IDs.
      const previous = previousResults.get(model)
      const useDelta =
        options.supportsDelta &&
        Boolean(lastResultId) &&
        previous?.id === lastResultId &&
        previous?.isCurrent() &&
        !modelContext.isShadowDocument &&
        !modelContext.mapRangeFromLsp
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
        token,
        useDelta && previous
          ? { serverId: previous.serverId, isCurrent: previous.isCurrent }
          : undefined
      )
      for (const response of responses) {
        if (model.isDisposed() || !response.isCurrent()) {
          continue
        }
        const converted = convertSemanticTokensResult(response.result)
        if (!converted) {
          continue
        }
        const finalTokens =
          !('edits' in converted) && modelContext.mapRangeFromLsp
            ? {
                data: projectSemanticTokensData(converted.data, model, modelContext.mapRangeFromLsp)
              }
            : converted
        const modelUri = model.uri.toString()
        if (
          model.isDisposed() ||
          !deps.resolveModelContext(model) ||
          !hasActiveSemanticTokensSupport(deps, modelContext)
        ) {
          return null
        }
        // Yield plugin lexical semantic decorations once real LSP semantic tokens land.
        setLspSemanticTokensActiveForModel(modelUri, true)
        if (finalTokens.resultId) {
          previousResults.set(model, {
            id: finalTokens.resultId,
            serverId: response.serverId,
            isCurrent: response.isSameSession
          })
        } else {
          previousResults.delete(model)
        }
        return finalTokens
      }
      return null
    },
    releaseDocumentSemanticTokens: () => {}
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
        if (model.isDisposed() || !response.isCurrent() || !isPlainRecord(response.result)) {
          continue
        }
        const data = toUint32Array(response.result.data)
        if (!data) {
          continue
        }
        const finalData = modelContext.mapRangeFromLsp
          ? projectSemanticTokensData(data, model, modelContext.mapRangeFromLsp)
          : data
        const modelUri = model.uri.toString()
        if (
          model.isDisposed() ||
          !deps.resolveModelContext(model) ||
          !hasActiveSemanticTokensSupport(deps, modelContext)
        ) {
          return null
        }
        setLspSemanticTokensActiveForModel(modelUri, true)
        const resultId =
          !modelContext.mapRangeFromLsp && typeof response.result.resultId === 'string'
            ? response.result.resultId
            : undefined
        return { ...(resultId ? { resultId } : {}), data: finalData }
      }
      return null
    }
  }
}
