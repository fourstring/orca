import type * as Monaco from 'monaco-editor'
import type { LspSessionStatusSnapshot } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { sessionMatchesLspDocument } from '../../../../runtime/lsp/lsp-session-state-store'
import type { LspAdapterRuntimeDeps } from './lsp-adapter-request-dispatch'
import {
  buildLanguageCapabilityProfile,
  isSessionActiveForCapabilities,
  type LspLanguageCapabilityProfile
} from './lsp-capability-matcher'
import type { LspModelContextRegistry } from './lsp-model-context-store'
import {
  createLspCodeActionProvider,
  createLspDocumentFormattingProvider,
  createLspDocumentRangeFormattingProvider,
  createLspDocumentSymbolProvider,
  createLspRenameProvider,
  type CorrelatedDiagnosticsLookup
} from './lsp-code-action-symbol-adapter'
import {
  createLspCompletionProvider,
  createLspSignatureHelpProvider
} from './lsp-completion-signature-adapter'
import {
  createLspDocumentSemanticTokensProvider,
  createLspInlayHintsProvider,
  createLspRangeSemanticTokensProvider,
  type LspProviderRefreshEvent
} from './lsp-inlay-semantic-tokens-adapter'
import {
  createLspDeclarationProvider,
  createLspDefinitionProvider,
  createLspDocumentHighlightProvider,
  createLspHoverProvider,
  createLspImplementationProvider,
  createLspReferenceProvider,
  createLspTypeDefinitionProvider
} from './lsp-navigation-references-adapter'

export type ProviderRegistrationSlot = {
  signature: string
  disposable: Monaco.IDisposable
}

export function collectActiveLspLanguageTargets(params: {
  sessions: readonly LspSessionStatusSnapshot[]
  modelContexts: LspModelContextRegistry
  registrations: Map<string, ProviderRegistrationSlot>
  previousSemanticCapableSessionKeys: ReadonlySet<string>
}): {
  activeLspLanguages: Map<string, Set<string>>
  nextSemanticCapableKeys: Set<string>
  shouldRefreshSemanticTokens: boolean
} {
  const { sessions, modelContexts, registrations, previousSemanticCapableSessionKeys } = params
  const allEntries = modelContexts.getAllEntries()
  const activeLspLanguages = new Map<string, Set<string>>()
  const nextSemanticCapableKeys = new Set<string>()
  const newlySemanticLspLanguages = new Set<string>()
  const ensureLanguage = (lang: string): Set<string> => {
    const paths = activeLspLanguages.get(lang) ?? new Set<string>()
    activeLspLanguages.set(lang, paths)
    return paths
  }
  for (const session of sessions) {
    if (!isSessionActiveForCapabilities(session)) {
      continue
    }
    const sessionLanguages = new Set<string>()
    const sessionFilePaths = new Set<string>()
    for (const languageId of session.languageIds) {
      if (languageId.trim() !== '*') {
        ensureLanguage(languageId)
        sessionLanguages.add(languageId)
      }
    }
    for (const entry of allEntries) {
      if (sessionMatchesLspDocument(session, entry.context.languageId, entry.context.filePath)) {
        ensureLanguage(entry.context.languageId).add(entry.context.filePath)
        sessionLanguages.add(entry.context.languageId)
        sessionFilePaths.add(entry.context.filePath)
      }
    }
    const isNewSession = !previousSemanticCapableSessionKeys.has(session.sessionKey)
    for (const lang of sessionLanguages) {
      const sessionProfile = buildLanguageCapabilityProfile([session], lang, sessionFilePaths)
      if (sessionProfile.semanticTokens.full || sessionProfile.semanticTokens.range) {
        nextSemanticCapableKeys.add(session.sessionKey)
        if (isNewSession) {
          newlySemanticLspLanguages.add(lang)
        }
      }
    }
  }

  let shouldRefreshSemanticTokens = false
  for (const lspLanguageId of newlySemanticLspLanguages) {
    for (const monacoLanguageId of modelContexts.getMonacoLanguageIdsForLspLanguage(
      lspLanguageId
    )) {
      if (
        registrations.has(`${monacoLanguageId}:semanticTokensFull`) ||
        registrations.has(`${monacoLanguageId}:semanticTokensRange`)
      ) {
        shouldRefreshSemanticTokens = true
        break
      }
    }
    if (shouldRefreshSemanticTokens) {
      break
    }
  }

  return { activeLspLanguages, nextSemanticCapableKeys, shouldRefreshSemanticTokens }
}

export function syncLanguageCapabilityProviders(params: {
  languageId: string
  profile: LspLanguageCapabilityProfile
  deps: LspAdapterRuntimeDeps
  registrations: Map<string, ProviderRegistrationSlot>
  desiredKeys: Set<string>
  onInlayHintRefresh: LspProviderRefreshEvent
  onSemanticTokensRefresh: LspProviderRefreshEvent
  getCorrelatedDiagnostics: CorrelatedDiagnosticsLookup
}): void {
  const {
    languageId,
    profile,
    deps,
    registrations,
    desiredKeys,
    onInlayHintRefresh,
    onSemanticTokensRefresh,
    getCorrelatedDiagnostics
  } = params
  const lang = deps.monaco.languages

  const sync = (
    key: string,
    signature: string | null,
    register: () => Monaco.IDisposable
  ): void => {
    if (signature === null) {
      return
    }
    desiredKeys.add(key)
    const existing = registrations.get(key)
    if (existing && existing.signature === signature) {
      return
    }
    existing?.disposable.dispose()
    registrations.set(key, { signature, disposable: register() })
  }

  sync(
    `${languageId}:completion`,
    profile.completion.enabled ? JSON.stringify(profile.completion) : null,
    () =>
      lang.registerCompletionItemProvider(
        languageId,
        createLspCompletionProvider(deps, profile.completion)
      )
  )
  sync(
    `${languageId}:signatureHelp`,
    profile.signatureHelp.enabled ? JSON.stringify(profile.signatureHelp) : null,
    () =>
      lang.registerSignatureHelpProvider(
        languageId,
        createLspSignatureHelpProvider(deps, profile.signatureHelp)
      )
  )
  sync(`${languageId}:hover`, profile.hover ? '1' : null, () =>
    lang.registerHoverProvider(languageId, createLspHoverProvider(deps))
  )
  sync(`${languageId}:definition`, profile.definition ? '1' : null, () =>
    lang.registerDefinitionProvider(languageId, createLspDefinitionProvider(deps))
  )
  sync(`${languageId}:declaration`, profile.declaration ? '1' : null, () =>
    lang.registerDeclarationProvider(languageId, createLspDeclarationProvider(deps))
  )
  sync(`${languageId}:typeDefinition`, profile.typeDefinition ? '1' : null, () =>
    lang.registerTypeDefinitionProvider(languageId, createLspTypeDefinitionProvider(deps))
  )
  sync(`${languageId}:implementation`, profile.implementation ? '1' : null, () =>
    lang.registerImplementationProvider(languageId, createLspImplementationProvider(deps))
  )
  sync(`${languageId}:references`, profile.references ? '1' : null, () =>
    lang.registerReferenceProvider(languageId, createLspReferenceProvider(deps))
  )
  sync(`${languageId}:documentHighlight`, profile.documentHighlight ? '1' : null, () =>
    lang.registerDocumentHighlightProvider(languageId, createLspDocumentHighlightProvider(deps))
  )
  sync(
    `${languageId}:codeAction`,
    profile.codeAction.enabled ? JSON.stringify(profile.codeAction) : null,
    () =>
      lang.registerCodeActionProvider(
        languageId,
        createLspCodeActionProvider(deps, {
          resolveProvider: profile.codeAction.resolveProvider,
          getCorrelatedDiagnostics
        }),
        profile.codeAction.codeActionKinds.length > 0
          ? { providedCodeActionKinds: profile.codeAction.codeActionKinds }
          : undefined
      )
  )
  sync(`${languageId}:documentSymbol`, profile.documentSymbol ? '1' : null, () =>
    lang.registerDocumentSymbolProvider(languageId, createLspDocumentSymbolProvider(deps))
  )
  sync(`${languageId}:rename`, profile.rename.enabled ? JSON.stringify(profile.rename) : null, () =>
    lang.registerRenameProvider(
      { language: languageId, exclusive: true },
      createLspRenameProvider(deps, profile.rename)
    )
  )
  sync(`${languageId}:formatting`, profile.documentFormatting ? '1' : null, () =>
    lang.registerDocumentFormattingEditProvider(
      languageId,
      createLspDocumentFormattingProvider(deps)
    )
  )
  sync(`${languageId}:rangeFormatting`, profile.documentRangeFormatting ? '1' : null, () =>
    lang.registerDocumentRangeFormattingEditProvider(
      languageId,
      createLspDocumentRangeFormattingProvider(deps)
    )
  )
  sync(
    `${languageId}:inlayHint`,
    profile.inlayHint.enabled ? JSON.stringify(profile.inlayHint) : null,
    () =>
      lang.registerInlayHintsProvider(
        languageId,
        createLspInlayHintsProvider(deps, {
          resolveProvider: profile.inlayHint.resolveProvider,
          onDidChangeInlayHints: onInlayHintRefresh
        })
      )
  )
  sync(
    `${languageId}:semanticTokensFull`,
    profile.semanticTokens.full && profile.semanticTokens.legend
      ? JSON.stringify({
          delta: profile.semanticTokens.delta,
          legend: profile.semanticTokens.legend
        })
      : null,
    () =>
      lang.registerDocumentSemanticTokensProvider(
        languageId,
        createLspDocumentSemanticTokensProvider(deps, {
          legend: profile.semanticTokens.legend!,
          supportsDelta: profile.semanticTokens.delta,
          onDidChange: onSemanticTokensRefresh
        })
      )
  )
  sync(
    `${languageId}:semanticTokensRange`,
    profile.semanticTokens.range && profile.semanticTokens.legend
      ? JSON.stringify(profile.semanticTokens.legend)
      : null,
    () =>
      lang.registerDocumentRangeSemanticTokensProvider(
        languageId,
        createLspRangeSemanticTokensProvider(deps, {
          legend: profile.semanticTokens.legend!,
          onDidChange: onSemanticTokensRefresh
        })
      )
  )
}
