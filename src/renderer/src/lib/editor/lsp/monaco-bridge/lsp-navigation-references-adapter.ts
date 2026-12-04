import type * as Monaco from 'monaco-editor'
import { isShadowSiblingUri } from '../../../../../../shared/lsp/uri-mapping/lsp-document-uri-codec'
import {
  dispatchLspDocumentRequest,
  mapLspRangeToModel,
  mapModelPositionToLsp,
  resolveNavigationTargetUri,
  type LspAdapterRuntimeDeps
} from './lsp-adapter-request-dispatch'
import type { LspModelContext } from './lsp-model-context-store'
import {
  isPlainRecord,
  isValidLspRange,
  lspHoverContentsToMonaco,
  lspRangeToMonaco,
  normalizeLspUriForMatch
} from './lsp-monaco-protocol-codec'

function mapRangeForTargetUri(
  context: LspModelContext,
  targetLspUri: string,
  range: { start: { line: number; character: number }; end: { line: number; character: number } }
): Monaco.IRange | null {
  if (normalizeLspUriForMatch(targetLspUri) === normalizeLspUriForMatch(context.documentUri)) {
    return mapLspRangeToModel(context, range)
  }
  return lspRangeToMonaco(range)
}

function resolveSafeNavigationUri(
  deps: LspAdapterRuntimeDeps,
  context: LspModelContext,
  targetLspUri: string
): Monaco.Uri | null {
  if (isShadowSiblingUri(targetLspUri)) {
    if (
      !context.isShadowDocument ||
      normalizeLspUriForMatch(targetLspUri) !== normalizeLspUriForMatch(context.documentUri)
    ) {
      return null
    }
    const remapped = context.resolveTargetUri?.(targetLspUri) ?? null
    return remapped && !isShadowSiblingUri(remapped.toString()) ? remapped : null
  }
  return resolveNavigationTargetUri(deps, context, targetLspUri)
}

function convertLocationOrLink(
  deps: LspAdapterRuntimeDeps,
  context: LspModelContext,
  entry: unknown
): Monaco.languages.LocationLink | null {
  if (!isPlainRecord(entry)) {
    return null
  }
  if (typeof entry.targetUri === 'string' && isValidLspRange(entry.targetRange)) {
    const uri = resolveSafeNavigationUri(deps, context, entry.targetUri)
    const range = uri ? mapRangeForTargetUri(context, entry.targetUri, entry.targetRange) : null
    if (!uri || !range) {
      return null
    }
    const targetSelectionRange = isValidLspRange(entry.targetSelectionRange)
      ? (mapRangeForTargetUri(context, entry.targetUri, entry.targetSelectionRange) ?? undefined)
      : undefined
    const originSelectionRange = isValidLspRange(entry.originSelectionRange)
      ? (mapLspRangeToModel(context, entry.originSelectionRange) ?? undefined)
      : undefined
    return {
      uri,
      range,
      ...(targetSelectionRange ? { targetSelectionRange } : {}),
      ...(originSelectionRange ? { originSelectionRange } : {})
    }
  }
  if (typeof entry.uri === 'string' && isValidLspRange(entry.range)) {
    const uri = resolveSafeNavigationUri(deps, context, entry.uri)
    const range = uri ? mapRangeForTargetUri(context, entry.uri, entry.range) : null
    return uri && range ? { uri, range } : null
  }
  return null
}

function collectLocationsFromResult(
  deps: LspAdapterRuntimeDeps,
  context: LspModelContext,
  result: unknown
): Monaco.languages.LocationLink[] {
  const rawList = Array.isArray(result) ? result : result ? [result] : []
  const links: Monaco.languages.LocationLink[] = []
  for (const entry of rawList) {
    const link = convertLocationOrLink(deps, context, entry)
    if (link) {
      links.push(link)
    }
  }
  return links
}

function dedupeLocationLinks(
  links: readonly Monaco.languages.LocationLink[]
): Monaco.languages.LocationLink[] {
  const seen = new Set<string>()
  const unique: Monaco.languages.LocationLink[] = []
  for (const link of links) {
    const key = `${link.uri.toString()}:${link.range.startLineNumber}:${link.range.startColumn}:${link.range.endLineNumber}:${link.range.endColumn}`
    if (!seen.has(key)) {
      seen.add(key)
      unique.push(link)
    }
  }
  return unique
}

async function provideNavigationLinks(
  deps: LspAdapterRuntimeDeps,
  method: string,
  model: Monaco.editor.ITextModel,
  position: Monaco.IPosition,
  token: Monaco.CancellationToken
): Promise<Monaco.languages.LocationLink[] | null> {
  const modelContext = deps.resolveModelContext(model)
  const lspPosition = modelContext ? mapModelPositionToLsp(modelContext, position) : null
  if (!modelContext || !lspPosition) {
    return null
  }
  const responses = await dispatchLspDocumentRequest(
    deps,
    modelContext,
    method,
    { textDocument: { uri: modelContext.documentUri }, position: lspPosition },
    token
  )
  const collected: Monaco.languages.LocationLink[] = []
  for (const response of responses) {
    collected.push(...collectLocationsFromResult(deps, modelContext, response.result))
  }
  const unique = dedupeLocationLinks(collected)
  return unique.length > 0 ? unique : null
}

export function createLspHoverProvider(
  deps: LspAdapterRuntimeDeps
): Monaco.languages.HoverProvider {
  return {
    provideHover: async (model, position, token) => {
      const modelContext = deps.resolveModelContext(model)
      const lspPosition = modelContext ? mapModelPositionToLsp(modelContext, position) : null
      if (!modelContext || !lspPosition) {
        return null
      }
      const responses = await dispatchLspDocumentRequest(
        deps,
        modelContext,
        'textDocument/hover',
        { textDocument: { uri: modelContext.documentUri }, position: lspPosition },
        token
      )
      const contents: Monaco.IMarkdownString[] = []
      let range: Monaco.IRange | undefined
      for (const response of responses) {
        if (!isPlainRecord(response.result)) {
          continue
        }
        const converted = lspHoverContentsToMonaco(response.result.contents)
        if (converted.length > 0) {
          contents.push(...converted)
          if (!range && isValidLspRange(response.result.range)) {
            range = mapLspRangeToModel(modelContext, response.result.range) ?? undefined
          }
        }
      }
      return contents.length > 0 ? { contents, ...(range ? { range } : {}) } : null
    }
  }
}

export function createLspDefinitionProvider(
  deps: LspAdapterRuntimeDeps
): Monaco.languages.DefinitionProvider {
  return {
    provideDefinition: (model, position, token) =>
      provideNavigationLinks(deps, 'textDocument/definition', model, position, token)
  }
}

export function createLspDeclarationProvider(
  deps: LspAdapterRuntimeDeps
): Monaco.languages.DeclarationProvider {
  return {
    provideDeclaration: (model, position, token) =>
      provideNavigationLinks(deps, 'textDocument/declaration', model, position, token)
  }
}

export function createLspTypeDefinitionProvider(
  deps: LspAdapterRuntimeDeps
): Monaco.languages.TypeDefinitionProvider {
  return {
    provideTypeDefinition: (model, position, token) =>
      provideNavigationLinks(deps, 'textDocument/typeDefinition', model, position, token)
  }
}

export function createLspImplementationProvider(
  deps: LspAdapterRuntimeDeps
): Monaco.languages.ImplementationProvider {
  return {
    provideImplementation: (model, position, token) =>
      provideNavigationLinks(deps, 'textDocument/implementation', model, position, token)
  }
}

export function createLspReferenceProvider(
  deps: LspAdapterRuntimeDeps
): Monaco.languages.ReferenceProvider {
  return {
    provideReferences: async (model, position, context, token) => {
      const modelContext = deps.resolveModelContext(model)
      const lspPosition = modelContext ? mapModelPositionToLsp(modelContext, position) : null
      if (!modelContext || !lspPosition) {
        return null
      }
      const responses = await dispatchLspDocumentRequest(
        deps,
        modelContext,
        'textDocument/references',
        {
          textDocument: { uri: modelContext.documentUri },
          position: lspPosition,
          context: { includeDeclaration: context.includeDeclaration }
        },
        token
      )
      const collected: Monaco.languages.LocationLink[] = []
      for (const response of responses) {
        const rawList = Array.isArray(response.result)
          ? response.result
          : response.result
            ? [response.result]
            : []
        const filtered = rawList.filter((item) => {
          const uri = isPlainRecord(item) ? (item.targetUri ?? item.uri) : undefined
          return typeof uri !== 'string' || !isShadowSiblingUri(uri)
        })
        collected.push(...collectLocationsFromResult(deps, modelContext, filtered))
      }
      const unique = dedupeLocationLinks(collected)
      return unique.length > 0 ? unique.map(({ uri, range }) => ({ uri, range })) : null
    }
  }
}

export function createLspDocumentHighlightProvider(
  deps: LspAdapterRuntimeDeps
): Monaco.languages.DocumentHighlightProvider {
  return {
    provideDocumentHighlights: async (model, position, token) => {
      const modelContext = deps.resolveModelContext(model)
      const lspPosition = modelContext ? mapModelPositionToLsp(modelContext, position) : null
      if (!modelContext || !lspPosition) {
        return null
      }
      const responses = await dispatchLspDocumentRequest(
        deps,
        modelContext,
        'textDocument/documentHighlight',
        { textDocument: { uri: modelContext.documentUri }, position: lspPosition },
        token
      )
      const highlights: Monaco.languages.DocumentHighlight[] = []
      for (const response of responses) {
        if (!Array.isArray(response.result)) {
          continue
        }
        for (const item of response.result) {
          const range =
            isPlainRecord(item) && isValidLspRange(item.range)
              ? mapLspRangeToModel(modelContext, item.range)
              : null
          if (range) {
            const numeric =
              typeof item.kind === 'number' && item.kind >= 1 && item.kind <= 3 ? item.kind - 1 : 0
            // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: 0 (Text), 1 (Read), and 2 (Write) are exact Monaco DocumentHighlightKind enum values
            const kind = numeric as Monaco.languages.DocumentHighlightKind
            highlights.push({ range, kind })
          }
        }
      }
      return highlights.length > 0 ? highlights : null
    }
  }
}
