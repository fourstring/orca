import type * as Monaco from 'monaco-editor'
import { isShadowSiblingUri } from '../../../../../../shared/lsp/uri-mapping/lsp-document-uri-codec'
import {
  dispatchLspDocumentRequest,
  mapLspRangeToModel,
  mapModelRangeToLsp,
  resolveNavigationTargetUri,
  type LspAdapterRuntimeDeps
} from './lsp-adapter-request-dispatch'
import type { LspModelContext } from './lsp-model-context-store'
import {
  isPlainRecord,
  isValidLspPosition,
  isValidLspRange,
  lspMarkupToMonacoMarkdown,
  lspPositionToMonaco,
  lspRangeToMonaco,
  lspTextEditToMonaco
} from './lsp-monaco-protocol-codec'
import type { LspProviderRefreshEvent } from './lsp-semantic-tokens-adapter'

export {
  createLspDocumentSemanticTokensProvider,
  createLspRangeSemanticTokensProvider,
  type LspProviderRefreshEvent
} from './lsp-semantic-tokens-adapter'

function toMonacoInlayHintKind(rawKind: unknown): Monaco.languages.InlayHintKind | undefined {
  if (rawKind === 1 || rawKind === 2) {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: LSP InlayHintKind 1 (Type) and 2 (Parameter) match Monaco InlayHintKind enum values
    return rawKind as Monaco.languages.InlayHintKind
  }
  return undefined
}

type InlayHintResolutionPayload = {
  isCurrent: () => boolean
  serverId: string
  context: LspModelContext
  rawHint: Record<string, unknown>
}

function convertInlayHintCommand(raw: unknown): Monaco.languages.Command | undefined {
  if (!isPlainRecord(raw) || typeof raw.command !== 'string' || typeof raw.title !== 'string') {
    return undefined
  }
  return {
    id: raw.command,
    title: raw.title,
    ...(Array.isArray(raw.arguments) ? { arguments: raw.arguments } : {})
  }
}

function convertInlayHintLabelPart(
  deps: LspAdapterRuntimeDeps,
  context: LspModelContext,
  raw: unknown
): Monaco.languages.InlayHintLabelPart | null {
  if (!isPlainRecord(raw) || typeof raw.value !== 'string') {
    return null
  }
  const tooltip =
    typeof raw.tooltip === 'string' ? raw.tooltip : lspMarkupToMonacoMarkdown(raw.tooltip)
  let location: Monaco.languages.Location | undefined
  if (
    isPlainRecord(raw.location) &&
    typeof raw.location.uri === 'string' &&
    isValidLspRange(raw.location.range) &&
    !isShadowSiblingUri(raw.location.uri)
  ) {
    location = {
      uri: resolveNavigationTargetUri(deps, context, raw.location.uri),
      range: lspRangeToMonaco(raw.location.range)
    }
  }
  const command = convertInlayHintCommand(raw.command)
  return {
    label: raw.value,
    ...(tooltip !== undefined ? { tooltip } : {}),
    ...(location ? { location } : {}),
    ...(command ? { command } : {})
  }
}

function convertInlayHintLabel(
  deps: LspAdapterRuntimeDeps,
  context: LspModelContext,
  rawLabel: unknown
): string | Monaco.languages.InlayHintLabelPart[] | null {
  if (typeof rawLabel === 'string') {
    return rawLabel
  }
  if (!Array.isArray(rawLabel)) {
    return null
  }
  const parts = rawLabel
    .map((part) => convertInlayHintLabelPart(deps, context, part))
    .filter((part): part is Monaco.languages.InlayHintLabelPart => part !== null)
  return parts.length > 0 ? parts : null
}

function convertInlayHint(
  deps: LspAdapterRuntimeDeps,
  context: LspModelContext,
  raw: Record<string, unknown>
): Monaco.languages.InlayHint | null {
  if (!isValidLspPosition(raw.position)) {
    return null
  }
  const label = convertInlayHintLabel(deps, context, raw.label)
  if (label === null) {
    return null
  }
  const mappedRange = mapLspRangeToModel(context, { start: raw.position, end: raw.position })
  const position = mappedRange
    ? { lineNumber: mappedRange.startLineNumber, column: mappedRange.startColumn }
    : lspPositionToMonaco(raw.position)
  const tooltip =
    typeof raw.tooltip === 'string' ? raw.tooltip : lspMarkupToMonacoMarkdown(raw.tooltip)
  const textEdits = Array.isArray(raw.textEdits)
    ? raw.textEdits
        .map(lspTextEditToMonaco)
        .filter((edit): edit is Monaco.languages.TextEdit => edit !== null)
    : undefined
  const kind = toMonacoInlayHintKind(raw.kind)

  return {
    position,
    label,
    ...(kind !== undefined ? { kind } : {}),
    ...(tooltip !== undefined ? { tooltip } : {}),
    ...(textEdits && textEdits.length > 0 ? { textEdits } : {}),
    ...(typeof raw.paddingLeft === 'boolean' ? { paddingLeft: raw.paddingLeft } : {}),
    ...(typeof raw.paddingRight === 'boolean' ? { paddingRight: raw.paddingRight } : {})
  }
}

export function createLspInlayHintsProvider(
  deps: LspAdapterRuntimeDeps,
  options: {
    resolveProvider: boolean
    onDidChangeInlayHints: LspProviderRefreshEvent
  }
): Monaco.languages.InlayHintsProvider {
  const resolutionMap = new WeakMap<Monaco.languages.InlayHint, InlayHintResolutionPayload>()

  const provider: Monaco.languages.InlayHintsProvider = {
    onDidChangeInlayHints: options.onDidChangeInlayHints,
    provideInlayHints: async (model, range, token) => {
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
        'textDocument/inlayHint',
        { textDocument: { uri: modelContext.documentUri }, range: lspRange },
        token
      )
      if (!responses.some((response) => response.isCurrent())) {
        return null
      }
      const hints: Monaco.languages.InlayHint[] = []
      for (const response of responses) {
        if (!response.isCurrent() || !Array.isArray(response.result)) {
          continue
        }
        for (const rawHint of response.result) {
          if (!isPlainRecord(rawHint)) {
            continue
          }
          const hint = convertInlayHint(deps, modelContext, rawHint)
          if (!hint) {
            continue
          }
          resolutionMap.set(hint, {
            isCurrent: response.isCurrent,
            serverId: response.serverId,
            context: modelContext,
            rawHint
          })
          hints.push(hint)
        }
      }
      return { hints, dispose: () => {} }
    }
  }

  if (options.resolveProvider) {
    provider.resolveInlayHint = async (hint, token) => {
      const meta = resolutionMap.get(hint)
      if (!meta) {
        return hint
      }
      const responses = await dispatchLspDocumentRequest(
        deps,
        meta.context,
        'inlayHint/resolve',
        meta.rawHint,
        token,
        { serverId: meta.serverId, isCurrent: meta.isCurrent }
      )
      const resolved = responses[0]?.result
      if (!isPlainRecord(resolved)) {
        return hint
      }
      return convertInlayHint(deps, meta.context, { ...meta.rawHint, ...resolved }) ?? hint
    }
  }

  return provider
}
