import { isPlainObjectRecord } from '../process-launch/lsp-file-uri-codec'

export type LspSessionCapabilityView = {
  readonly capabilities: Readonly<Record<string, unknown>> | undefined
  readonly dynamicCapabilities: Readonly<Record<string, unknown>>
}

type CapabilitySpecMatcher = (spec: unknown, dynamicMethod?: string) => boolean

type LspMethodCapabilityRule = {
  readonly staticKey: string
  readonly dynamicMethods: readonly string[]
  readonly matches?: CapabilitySpecMatcher
}

const isEnabledCapability: CapabilitySpecMatcher = (spec) =>
  spec !== undefined && spec !== false && spec !== null

const hasResolveProvider: CapabilitySpecMatcher = (spec) =>
  isPlainObjectRecord(spec) && spec.resolveProvider === true

const hasPrepareProvider: CapabilitySpecMatcher = (spec) =>
  isPlainObjectRecord(spec) && spec.prepareProvider === true

const supportsSemanticTokensFull: CapabilitySpecMatcher = (spec, dynamicMethod) => {
  if (dynamicMethod === 'textDocument/semanticTokens/full') {
    return spec === true || (isPlainObjectRecord(spec) && spec.full !== false)
  }
  return isPlainObjectRecord(spec) && (spec.full === true || isPlainObjectRecord(spec.full))
}

const supportsSemanticTokensDelta: CapabilitySpecMatcher = (spec) =>
  isPlainObjectRecord(spec) && isPlainObjectRecord(spec.full) && spec.full.delta === true

const supportsSemanticTokensRange: CapabilitySpecMatcher = (spec, dynamicMethod) => {
  if (dynamicMethod === 'textDocument/semanticTokens/range') {
    return spec === true || (isPlainObjectRecord(spec) && spec.range !== false)
  }
  return isPlainObjectRecord(spec) && (spec.range === true || isPlainObjectRecord(spec.range))
}

const METHOD_CAPABILITY_RULES: Readonly<Record<string, LspMethodCapabilityRule>> = {
  'textDocument/completion': {
    staticKey: 'completionProvider',
    dynamicMethods: ['textDocument/completion']
  },
  'completionItem/resolve': {
    staticKey: 'completionProvider',
    dynamicMethods: ['textDocument/completion'],
    matches: hasResolveProvider
  },
  'textDocument/hover': {
    staticKey: 'hoverProvider',
    dynamicMethods: ['textDocument/hover']
  },
  'textDocument/signatureHelp': {
    staticKey: 'signatureHelpProvider',
    dynamicMethods: ['textDocument/signatureHelp']
  },
  'textDocument/declaration': {
    staticKey: 'declarationProvider',
    dynamicMethods: ['textDocument/declaration']
  },
  'textDocument/definition': {
    staticKey: 'definitionProvider',
    dynamicMethods: ['textDocument/definition']
  },
  'textDocument/typeDefinition': {
    staticKey: 'typeDefinitionProvider',
    dynamicMethods: ['textDocument/typeDefinition']
  },
  'textDocument/implementation': {
    staticKey: 'implementationProvider',
    dynamicMethods: ['textDocument/implementation']
  },
  'textDocument/references': {
    staticKey: 'referencesProvider',
    dynamicMethods: ['textDocument/references']
  },
  'textDocument/documentHighlight': {
    staticKey: 'documentHighlightProvider',
    dynamicMethods: ['textDocument/documentHighlight']
  },
  'textDocument/documentSymbol': {
    staticKey: 'documentSymbolProvider',
    dynamicMethods: ['textDocument/documentSymbol']
  },
  'textDocument/codeAction': {
    staticKey: 'codeActionProvider',
    dynamicMethods: ['textDocument/codeAction']
  },
  'codeAction/resolve': {
    staticKey: 'codeActionProvider',
    dynamicMethods: ['textDocument/codeAction'],
    matches: hasResolveProvider
  },
  'textDocument/codeLens': {
    staticKey: 'codeLensProvider',
    dynamicMethods: ['textDocument/codeLens']
  },
  'codeLens/resolve': {
    staticKey: 'codeLensProvider',
    dynamicMethods: ['textDocument/codeLens'],
    matches: hasResolveProvider
  },
  'textDocument/formatting': {
    staticKey: 'documentFormattingProvider',
    dynamicMethods: ['textDocument/formatting']
  },
  'textDocument/rangeFormatting': {
    staticKey: 'documentRangeFormattingProvider',
    dynamicMethods: ['textDocument/rangeFormatting']
  },
  'textDocument/onTypeFormatting': {
    staticKey: 'documentOnTypeFormattingProvider',
    dynamicMethods: ['textDocument/onTypeFormatting']
  },
  'textDocument/rename': {
    staticKey: 'renameProvider',
    dynamicMethods: ['textDocument/rename']
  },
  'textDocument/prepareRename': {
    staticKey: 'renameProvider',
    dynamicMethods: ['textDocument/rename'],
    matches: hasPrepareProvider
  },
  'textDocument/inlayHint': {
    staticKey: 'inlayHintProvider',
    dynamicMethods: ['textDocument/inlayHint']
  },
  'inlayHint/resolve': {
    staticKey: 'inlayHintProvider',
    dynamicMethods: ['textDocument/inlayHint'],
    matches: hasResolveProvider
  },
  'textDocument/semanticTokens/full': {
    staticKey: 'semanticTokensProvider',
    dynamicMethods: ['textDocument/semanticTokens', 'textDocument/semanticTokens/full'],
    matches: supportsSemanticTokensFull
  },
  'textDocument/semanticTokens/full/delta': {
    staticKey: 'semanticTokensProvider',
    dynamicMethods: ['textDocument/semanticTokens', 'textDocument/semanticTokens/full'],
    matches: supportsSemanticTokensDelta
  },
  'textDocument/semanticTokens/range': {
    staticKey: 'semanticTokensProvider',
    dynamicMethods: ['textDocument/semanticTokens', 'textDocument/semanticTokens/range'],
    matches: supportsSemanticTokensRange
  },
  'textDocument/diagnostic': {
    staticKey: 'diagnosticProvider',
    dynamicMethods: ['textDocument/diagnostic']
  },
  'textDocument/prepareCallHierarchy': {
    staticKey: 'callHierarchyProvider',
    dynamicMethods: ['textDocument/prepareCallHierarchy']
  },
  'callHierarchy/incomingCalls': {
    staticKey: 'callHierarchyProvider',
    dynamicMethods: ['textDocument/prepareCallHierarchy']
  },
  'callHierarchy/outgoingCalls': {
    staticKey: 'callHierarchyProvider',
    dynamicMethods: ['textDocument/prepareCallHierarchy']
  },
  'workspace/symbol': {
    staticKey: 'workspaceSymbolProvider',
    dynamicMethods: ['workspace/symbol']
  },
  'workspace/executeCommand': {
    staticKey: 'executeCommandProvider',
    dynamicMethods: ['workspace/executeCommand']
  }
}

function matchesDocumentSelector(selector: unknown, languageId: string | undefined): boolean {
  if (!languageId || !Array.isArray(selector) || selector.length === 0) {
    return true
  }
  const normalizedTarget = languageId.trim().toLowerCase()
  if (!normalizedTarget) {
    return true
  }
  return selector.some((entry) => {
    if (typeof entry === 'string') {
      const candidate = entry.trim().toLowerCase()
      return candidate === '*' || candidate === normalizedTarget
    }
    if (!isPlainObjectRecord(entry)) {
      return false
    }
    if (typeof entry.language !== 'string') {
      return true
    }
    const candidate = entry.language.trim().toLowerCase()
    return candidate === '*' || candidate === normalizedTarget
  })
}

export function sessionSupportsLspRequestMethod(
  caps: LspSessionCapabilityView,
  method: string,
  languageId?: string
): boolean {
  if (!Object.hasOwn(METHOD_CAPABILITY_RULES, method)) {
    return true
  }
  if (caps.capabilities === undefined) {
    return true
  }
  const rule = METHOD_CAPABILITY_RULES[method]
  const matchSpec = rule.matches ?? isEnabledCapability
  const staticSpec = caps.capabilities[rule.staticKey]
  if (isEnabledCapability(staticSpec) && matchSpec(staticSpec)) {
    return true
  }
  for (const dynMethod of rule.dynamicMethods) {
    const raw = caps.dynamicCapabilities[dynMethod]
    const items = Array.isArray(raw) ? raw : raw !== undefined ? [raw] : []
    for (const item of items) {
      if (!isEnabledCapability(item)) {
        continue
      }
      if (
        isPlainObjectRecord(item) &&
        !matchesDocumentSelector(item.documentSelector, languageId)
      ) {
        continue
      }
      if (matchSpec(item, dynMethod)) {
        return true
      }
    }
  }
  return false
}
