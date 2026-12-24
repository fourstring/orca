export type LspSessionCapabilityView = {
  readonly capabilities?: Readonly<Record<string, unknown>>
  readonly dynamicCapabilities?: Readonly<Record<string, unknown>>
  readonly languageIds?: readonly string[]
}

type CapabilitySpecMatcher = (spec: unknown, dynamicMethod?: string) => boolean

type LspMethodCapabilityRule = {
  readonly staticKey: string
  readonly dynamicMethods: readonly string[]
  readonly matches?: CapabilitySpecMatcher
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const isEnabledCapability: CapabilitySpecMatcher = (spec) =>
  spec !== undefined && spec !== false && spec !== null

const hasResolveProvider: CapabilitySpecMatcher = (spec) =>
  isPlainRecord(spec) && spec.resolveProvider === true

const hasPrepareProvider: CapabilitySpecMatcher = (spec) =>
  isPlainRecord(spec) && spec.prepareProvider === true

const supportsSemanticTokensFull: CapabilitySpecMatcher = (spec, dynamicMethod) => {
  if (dynamicMethod === 'textDocument/semanticTokens/full') {
    return spec === true || (isPlainRecord(spec) && spec.full !== false)
  }
  return isPlainRecord(spec) && (spec.full === true || isPlainRecord(spec.full))
}

const supportsSemanticTokensDelta: CapabilitySpecMatcher = (spec) =>
  isPlainRecord(spec) && isPlainRecord(spec.full) && spec.full.delta === true

const supportsSemanticTokensRange: CapabilitySpecMatcher = (spec, dynamicMethod) => {
  if (dynamicMethod === 'textDocument/semanticTokens/range') {
    return spec === true || (isPlainRecord(spec) && spec.range !== false)
  }
  return isPlainRecord(spec) && (spec.range === true || isPlainRecord(spec.range))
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

function collectAllowedLanguages(
  languageId: string | undefined,
  extraLanguageIds?: readonly string[]
): Set<string> | null {
  const normalized = new Set<string>()
  if (languageId) {
    const trimmed = languageId.trim().toLowerCase()
    if (trimmed) {
      normalized.add(trimmed)
    }
  }
  if (extraLanguageIds) {
    for (const extra of extraLanguageIds) {
      const trimmed = extra.trim().toLowerCase()
      if (trimmed && trimmed !== '*') {
        normalized.add(trimmed)
      }
    }
  }
  return normalized.size > 0 ? normalized : null
}

function matchesDocumentSelector(
  selector: unknown,
  allowedLanguages: ReadonlySet<string> | null
): boolean {
  if (!allowedLanguages || !Array.isArray(selector) || selector.length === 0) {
    return true
  }
  return selector.some((entry) => {
    if (typeof entry === 'string') {
      const candidate = entry.trim().toLowerCase()
      return candidate === '*' || allowedLanguages.has(candidate)
    }
    if (!isPlainRecord(entry)) {
      return false
    }
    if (typeof entry.language !== 'string') {
      return true
    }
    const candidate = entry.language.trim().toLowerCase()
    return candidate === '*' || allowedLanguages.has(candidate)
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
  const dynamic = caps.dynamicCapabilities
  if (!dynamic) {
    return false
  }
  const allowedLanguages = collectAllowedLanguages(languageId, caps.languageIds)
  for (const dynMethod of rule.dynamicMethods) {
    const raw = dynamic[dynMethod]
    const items = Array.isArray(raw) ? raw : raw !== undefined ? [raw] : []
    for (const item of items) {
      if (!isEnabledCapability(item)) {
        continue
      }
      if (
        isPlainRecord(item) &&
        !matchesDocumentSelector(item.documentSelector, allowedLanguages)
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
