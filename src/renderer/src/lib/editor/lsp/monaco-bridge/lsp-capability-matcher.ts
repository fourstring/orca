import type * as Monaco from 'monaco-editor'
import {
  sessionMatchesLspFileExtension,
  sessionMatchesLspLanguageId
} from '@/runtime/lsp/lsp-session-state-store'
import type { LspSessionStatusSnapshot } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { isPlainRecord } from './lsp-monaco-protocol-codec'

export type LspLanguageCapabilityProfile = {
  completion: { enabled: boolean; triggerCharacters: string[]; resolveProvider: boolean }
  signatureHelp: { enabled: boolean; triggerCharacters: string[]; retriggerCharacters: string[] }
  hover: boolean
  definition: boolean
  declaration: boolean
  typeDefinition: boolean
  implementation: boolean
  references: boolean
  documentHighlight: boolean
  codeAction: { enabled: boolean; codeActionKinds: string[]; resolveProvider: boolean }
  documentSymbol: boolean
  rename: { enabled: boolean; prepareProvider: boolean }
  documentFormatting: boolean
  documentRangeFormatting: boolean
  inlayHint: { enabled: boolean; resolveProvider: boolean }
  semanticTokens: {
    full: boolean
    delta: boolean
    range: boolean
    legend: Monaco.languages.SemanticTokensLegend | null
  }
  diagnosticPull: { enabled: boolean; identifier?: string }
}

const SIMPLE_CAPABILITIES = [
  ['hover', 'hoverProvider', 'textDocument/hover'],
  ['definition', 'definitionProvider', 'textDocument/definition'],
  ['declaration', 'declarationProvider', 'textDocument/declaration'],
  ['typeDefinition', 'typeDefinitionProvider', 'textDocument/typeDefinition'],
  ['implementation', 'implementationProvider', 'textDocument/implementation'],
  ['references', 'referencesProvider', 'textDocument/references'],
  ['documentHighlight', 'documentHighlightProvider', 'textDocument/documentHighlight'],
  ['documentSymbol', 'documentSymbolProvider', 'textDocument/documentSymbol'],
  ['documentFormatting', 'documentFormattingProvider', 'textDocument/formatting'],
  ['documentRangeFormatting', 'documentRangeFormattingProvider', 'textDocument/rangeFormatting']
] as const

export function isSessionActiveForCapabilities(session: LspSessionStatusSnapshot): boolean {
  return session.state !== 'stopped' && session.state !== 'error'
}

function matchesDocumentSelector(
  selector: unknown,
  allowedLanguageIds: readonly string[]
): boolean {
  if (!Array.isArray(selector) || selector.length === 0) {
    return true
  }
  return selector.some((entry) => {
    if (typeof entry === 'string') {
      return entry.trim() === '*' || sessionMatchesLspLanguageId(allowedLanguageIds, entry)
    }
    if (!isPlainRecord(entry)) {
      return false
    }
    return typeof entry.language === 'string'
      ? entry.language.trim() === '*' ||
          sessionMatchesLspLanguageId(allowedLanguageIds, entry.language)
      : true
  })
}

function collectCapabilitySpecs(
  session: LspSessionStatusSnapshot,
  staticKey: string,
  dynamicMethods: readonly string[],
  allowedLanguageIds: readonly string[]
): unknown[] {
  const specs: unknown[] = []
  const staticCap = session.capabilities?.[staticKey]
  if (staticCap !== undefined && staticCap !== false && staticCap !== null) {
    specs.push(staticCap)
  }
  const dynamic = session.dynamicCapabilities
  if (!dynamic) {
    return specs
  }
  for (const method of dynamicMethods) {
    const raw = dynamic[method]
    const items = Array.isArray(raw) ? raw : raw !== undefined ? [raw] : []
    for (const item of items) {
      if (item === false || item === null || item === undefined) {
        continue
      }
      if (
        isPlainRecord(item) &&
        !matchesDocumentSelector(item.documentSelector, allowedLanguageIds)
      ) {
        continue
      }
      specs.push(item)
    }
  }
  return specs
}

function addStrings(target: Set<string>, value: unknown): void {
  if (!Array.isArray(value)) {
    return
  }
  for (const item of value) {
    if (typeof item === 'string' && item.length > 0) {
      target.add(item)
    }
  }
}

function extractSemanticLegend(
  spec: Record<string, unknown>
): Monaco.languages.SemanticTokensLegend | null {
  if (!isPlainRecord(spec.legend) || !Array.isArray(spec.legend.tokenTypes)) {
    return null
  }
  const tokenTypes = spec.legend.tokenTypes.filter(
    (item): item is string => typeof item === 'string'
  )
  const tokenModifiers = Array.isArray(spec.legend.tokenModifiers)
    ? spec.legend.tokenModifiers.filter((item): item is string => typeof item === 'string')
    : []
  return tokenTypes.length > 0 ? { tokenTypes, tokenModifiers } : null
}

export function buildLanguageCapabilityProfile(
  sessions: readonly LspSessionStatusSnapshot[],
  languageId: string,
  filePathOrPaths?: string | Iterable<string>
): LspLanguageCapabilityProfile {
  const filePaths: readonly string[] =
    typeof filePathOrPaths === 'string'
      ? [filePathOrPaths]
      : filePathOrPaths
        ? [...filePathOrPaths]
        : []
  const completionTriggers = new Set<string>()
  const sigTriggers = new Set<string>()
  const sigRetriggers = new Set<string>()
  const codeActionKinds = new Set<string>()
  const flags: Record<(typeof SIMPLE_CAPABILITIES)[number][0], boolean> = {
    hover: false,
    definition: false,
    declaration: false,
    typeDefinition: false,
    implementation: false,
    references: false,
    documentHighlight: false,
    documentSymbol: false,
    documentFormatting: false,
    documentRangeFormatting: false
  }
  let completionEnabled = false
  let completionResolve = false
  let sigEnabled = false
  let codeActionEnabled = false
  let codeActionResolve = false
  let renameEnabled = false
  let renamePrepare = false
  let inlayEnabled = false
  let inlayResolve = false
  let semanticFull = false
  let semanticDelta = false
  let semanticRange = false
  let semanticLegend: Monaco.languages.SemanticTokensLegend | null = null
  let diagnosticPullEnabled = false
  let diagnosticIdentifier: string | undefined

  for (const session of sessions) {
    if (!isSessionActiveForCapabilities(session)) {
      continue
    }
    const matchedByLang = sessionMatchesLspLanguageId(session.languageIds, languageId)
    const matchedByExt = filePaths.some((fp) =>
      sessionMatchesLspFileExtension(session.fileExtensions, fp)
    )
    if (!matchedByLang && !matchedByExt) {
      continue
    }
    const selectorLanguages = matchedByExt ? [languageId, ...session.languageIds] : [languageId]
    const specsOf = (staticKey: string, dynamicMethods: readonly string[]) =>
      collectCapabilitySpecs(session, staticKey, dynamicMethods, selectorLanguages)

    for (const [flagKey, staticKey, dynamicMethod] of SIMPLE_CAPABILITIES) {
      if (specsOf(staticKey, [dynamicMethod]).length > 0) {
        flags[flagKey] = true
      }
    }
    for (const spec of specsOf('completionProvider', ['textDocument/completion'])) {
      completionEnabled = true
      if (isPlainRecord(spec)) {
        addStrings(completionTriggers, spec.triggerCharacters)
        completionResolve ||= spec.resolveProvider === true
      }
    }
    for (const spec of specsOf('signatureHelpProvider', ['textDocument/signatureHelp'])) {
      sigEnabled = true
      if (isPlainRecord(spec)) {
        addStrings(sigTriggers, spec.triggerCharacters)
        addStrings(sigRetriggers, spec.retriggerCharacters)
      }
    }
    for (const spec of specsOf('codeActionProvider', ['textDocument/codeAction'])) {
      codeActionEnabled = true
      if (isPlainRecord(spec)) {
        addStrings(codeActionKinds, spec.codeActionKinds)
        codeActionResolve ||= spec.resolveProvider === true
      }
    }
    for (const spec of specsOf('renameProvider', ['textDocument/rename'])) {
      renameEnabled = true
      if (isPlainRecord(spec) && spec.prepareProvider === true) {
        renamePrepare = true
      }
    }
    for (const spec of specsOf('inlayHintProvider', ['textDocument/inlayHint'])) {
      inlayEnabled = true
      if (isPlainRecord(spec) && spec.resolveProvider === true) {
        inlayResolve = true
      }
    }
    for (const spec of specsOf('semanticTokensProvider', [
      'textDocument/semanticTokens',
      'textDocument/semanticTokens/full',
      'textDocument/semanticTokens/range'
    ])) {
      if (!isPlainRecord(spec)) {
        continue
      }
      semanticLegend ??= extractSemanticLegend(spec)
      if (spec.full === true) {
        semanticFull = true
      } else if (isPlainRecord(spec.full)) {
        semanticFull = true
        semanticDelta ||= spec.full.delta === true
      }
      if (spec.range === true || isPlainRecord(spec.range)) {
        semanticRange = true
      }
    }
    for (const spec of specsOf('diagnosticProvider', ['textDocument/diagnostic'])) {
      diagnosticPullEnabled = true
      if (isPlainRecord(spec) && typeof spec.identifier === 'string') {
        diagnosticIdentifier ??= spec.identifier
      }
    }
  }

  return {
    ...flags,
    completion: {
      enabled: completionEnabled,
      triggerCharacters: [...completionTriggers].sort(),
      resolveProvider: completionResolve
    },
    signatureHelp: {
      enabled: sigEnabled,
      triggerCharacters: [...sigTriggers].sort(),
      retriggerCharacters: [...sigRetriggers].sort()
    },
    codeAction: {
      enabled: codeActionEnabled,
      codeActionKinds: [...codeActionKinds].sort(),
      resolveProvider: codeActionResolve
    },
    rename: { enabled: renameEnabled, prepareProvider: renamePrepare },
    inlayHint: { enabled: inlayEnabled, resolveProvider: inlayResolve },
    semanticTokens: {
      full: semanticFull && semanticLegend !== null,
      delta: semanticDelta && semanticLegend !== null,
      range: semanticRange && semanticLegend !== null,
      legend: semanticLegend
    },
    diagnosticPull: {
      enabled: diagnosticPullEnabled,
      ...(diagnosticIdentifier ? { identifier: diagnosticIdentifier } : {})
    }
  }
}

export type LspTreeSitterFallbackCapability =
  | 'definition'
  | 'references'
  | 'documentSymbol'
  | 'hover'
  | 'documentHighlight'

export function hasLiveLspCapabilityForDocument(
  sessions: readonly LspSessionStatusSnapshot[],
  languageId: string,
  filePath: string,
  capability: LspTreeSitterFallbackCapability
): boolean {
  // Match LspManagedSession.isLive: only live initialized sessions serve requests.
  const liveSessions = sessions.filter((s) => s.state === 'ready' || s.state === 'indexing')
  if (liveSessions.length === 0) {
    return false
  }
  return buildLanguageCapabilityProfile(liveSessions, languageId, filePath)[capability]
}
