import type { LspSessionStatusSnapshot } from '../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { getLspRuntimeClient, type LspRuntimeClient } from '../../../runtime/lsp/lsp-runtime-client'

// Monaco's TS WorkerManager has no idle stop, so one viewed .ts file kept a ~40 MB worker alive for the session.
export const TS_WORKER_IDLE_STOP_MS = 60_000

const TS_LANGUAGE_IDS = new Set(['typescript', 'javascript'])
const TS_JS_LSP_LANGUAGE_IDS = new Set([
  'typescript',
  'typescriptreact',
  'javascript',
  'javascriptreact'
])

export type MonacoTsModeConfiguration = {
  readonly completionItems?: boolean
  readonly hovers?: boolean
  readonly documentSymbols?: boolean
  readonly definitions?: boolean
  readonly references?: boolean
  readonly documentHighlights?: boolean
  readonly rename?: boolean
  readonly diagnostics?: boolean
  readonly documentRangeFormattingEdits?: boolean
  readonly signatureHelp?: boolean
  readonly onTypeFormattingEdits?: boolean
  readonly codeActions?: boolean
  readonly inlayHints?: boolean
}

export const YIELDED_TS_MODE_CONFIGURATION: Readonly<MonacoTsModeConfiguration> = Object.freeze({
  completionItems: false,
  hovers: false,
  signatureHelp: false,
  definitions: false,
  references: false,
  documentHighlights: false,
  rename: false,
  codeActions: false,
  inlayHints: false,
  documentSymbols: false,
  diagnostics: false,
  documentRangeFormattingEdits: false,
  onTypeFormattingEdits: false
})

export const DEFAULT_FALLBACK_TS_MODE_CONFIGURATION: Readonly<MonacoTsModeConfiguration> =
  Object.freeze({
    completionItems: true,
    hovers: true,
    signatureHelp: true,
    definitions: true,
    references: true,
    documentHighlights: true,
    rename: true,
    codeActions: true,
    inlayHints: true,
    documentSymbols: true,
    diagnostics: false,
    documentRangeFormattingEdits: true,
    onTypeFormattingEdits: true
  })

type Model = { getLanguageId(): string }
type ModelEvent<Event> = (listener: (event: Event) => void) => { dispose(): void }
type LanguageDefaults<Options> = {
  getCompilerOptions(): Options
  setCompilerOptions(options: Options): void
}
type ModeConfigurableDefaults = {
  readonly modeConfiguration: MonacoTsModeConfiguration
  setModeConfiguration(modeConfiguration: MonacoTsModeConfiguration): void
}

/** The slice of the monaco namespace this reads; the real namespace satisfies it structurally. */
export type MonacoTsWorkerHost<Options> = {
  editor: {
    getModels(): readonly Model[]
    onWillDisposeModel: ModelEvent<Model>
    onDidChangeModelLanguage: ModelEvent<{ model: Model; oldLanguage: string }>
  }
  typescript: {
    typescriptDefaults: LanguageDefaults<Options>
    javascriptDefaults: LanguageDefaults<Options>
  }
}

export type MonacoTsWorkerYieldHost = {
  typescript: {
    typescriptDefaults: ModeConfigurableDefaults
    javascriptDefaults: ModeConfigurableDefaults
  }
}

export type TsWorkerLspSessionClient = Pick<
  LspRuntimeClient,
  'getSessionsForScope' | 'subscribeSessions'
>

const GATED_PROVIDER_FEATURES = [
  ['registerCompletionItemProvider', 'completionItems'],
  ['registerHoverProvider', 'hovers'],
  ['registerSignatureHelpProvider', 'signatureHelp'],
  ['registerDefinitionProvider', 'definitions'],
  ['registerReferenceProvider', 'references'],
  ['registerDocumentHighlightProvider', 'documentHighlights'],
  ['registerRenameProvider', 'rename'],
  ['registerCodeActionProvider', 'codeActions'],
  ['registerInlayHintsProvider', 'inlayHints'],
  ['registerDocumentSymbolProvider', 'documentSymbols'],
  ['registerDocumentRangeFormattingEditProvider', 'documentRangeFormattingEdits'],
  ['registerOnTypeFormattingEditProvider', 'onTypeFormattingEdits']
] as const

type ProviderFeatureKey = (typeof GATED_PROVIDER_FEATURES)[number][1]
type ProviderRegistrarMethod = (typeof GATED_PROVIDER_FEATURES)[number][0]

export type MonacoTsProviderGateHost = MonacoTsWorkerYieldHost & {
  languages: Record<ProviderRegistrarMethod, (...args: never[]) => unknown>
}

export function isTsJsLspSessionActive(session: LspSessionStatusSnapshot): boolean {
  if (session.state !== 'ready' && session.state !== 'indexing') {
    return false
  }
  if (session.serverId === 'vtsls') {
    return true
  }
  return session.languageIds.some((id) => TS_JS_LSP_LANGUAGE_IDS.has(id.toLowerCase()))
}

export function hasActiveTsJsLspSession(sessions: readonly LspSessionStatusSnapshot[]): boolean {
  return sessions.some(isTsJsLspSessionActive)
}

function captureFallbackModeConfig(defaults: ModeConfigurableDefaults): MonacoTsModeConfiguration {
  const current = defaults.modeConfiguration
  if (!current || Object.keys(current).length === 0) {
    return { ...DEFAULT_FALLBACK_TS_MODE_CONFIGURATION }
  }
  return { ...current }
}

/**
 * Yields Monaco's built-in TS/JS language features and terminates `tsWorker` whenever an active
 * TS/JS LSP session (such as `vtsls`) is ready, restoring built-in fallback if none remain.
 */
export function installMonacoTsWorkerYield(
  monaco: MonacoTsWorkerYieldHost,
  client: TsWorkerLspSessionClient = getLspRuntimeClient()
): () => void {
  const tsFallback = captureFallbackModeConfig(monaco.typescript.typescriptDefaults)
  const jsFallback = captureFallbackModeConfig(monaco.typescript.javascriptDefaults)
  let yielded = false

  const reconcile = (): void => {
    const shouldYield = hasActiveTsJsLspSession(client.getSessionsForScope())
    if (shouldYield === yielded) {
      return
    }
    yielded = shouldYield
    if (shouldYield) {
      monaco.typescript.typescriptDefaults.setModeConfiguration({
        ...YIELDED_TS_MODE_CONFIGURATION
      })
      monaco.typescript.javascriptDefaults.setModeConfiguration({
        ...YIELDED_TS_MODE_CONFIGURATION
      })
      return
    }
    monaco.typescript.typescriptDefaults.setModeConfiguration({ ...tsFallback })
    monaco.typescript.javascriptDefaults.setModeConfiguration({ ...jsFallback })
  }

  reconcile()
  return client.subscribeSessions(reconcile)
}

type BuiltinTsWorkerProvider = Record<string, unknown> & { _worker: unknown }

function isBuiltinTsWorkerAdapter(provider: unknown): provider is BuiltinTsWorkerProvider {
  return (
    typeof provider === 'object' &&
    provider !== null &&
    '_worker' in provider &&
    typeof provider._worker === 'function'
  )
}

function gateBuiltinTsProvider(
  provider: BuiltinTsWorkerProvider,
  defaults: ModeConfigurableDefaults,
  featureKey: ProviderFeatureKey
): BuiltinTsWorkerProvider {
  const proto: unknown = Object.getPrototypeOf(provider)
  const keys = new Set<string>(Object.getOwnPropertyNames(provider))
  if (typeof proto === 'object' && proto !== null && proto !== Object.prototype) {
    for (const key of Object.getOwnPropertyNames(proto)) {
      keys.add(key)
    }
  }
  for (const key of keys) {
    if (!key.startsWith('provide') && !key.startsWith('resolve')) {
      continue
    }
    const member = provider[key]
    if (typeof member !== 'function') {
      continue
    }
    provider[key] = (...args: unknown[]) => {
      if (defaults.modeConfiguration[featureKey] === false) {
        return undefined
      }
      return member.apply(provider, args)
    }
  }
  return provider
}

/**
 * Guards Monaco's built-in `tsMode` adapters (which read `modeConfiguration` only once at load
 * time) so transitioning to yielded mode stops them from calling or respawning `tsWorker`.
 */
export function installMonacoTsWorkerProviderGate(monaco: MonacoTsProviderGateHost): void {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Monaco language registrar methods accept (languageSelector, provider, ...rest) at runtime.
  const languages = monaco.languages as unknown as Record<
    ProviderRegistrarMethod,
    (languageSelector: unknown, provider: unknown, ...rest: unknown[]) => unknown
  >
  for (const [methodName, featureKey] of GATED_PROVIDER_FEATURES) {
    const original = languages[methodName]
    if (typeof original !== 'function') {
      continue
    }
    languages[methodName] = (languageSelector: unknown, provider: unknown, ...rest: unknown[]) => {
      if (
        (languageSelector === 'typescript' || languageSelector === 'javascript') &&
        isBuiltinTsWorkerAdapter(provider)
      ) {
        const defaults =
          languageSelector === 'typescript'
            ? monaco.typescript.typescriptDefaults
            : monaco.typescript.javascriptDefaults
        return original.call(
          languages,
          languageSelector,
          gateBuiltinTsProvider(provider, defaults, featureKey),
          ...rest
        )
      }
      return original.call(languages, languageSelector, provider, ...rest)
    }
  }
}

export function installMonacoTsWorkerIdleStop<Options>(
  monaco: MonacoTsWorkerHost<Options>,
  delayMs = TS_WORKER_IDLE_STOP_MS
): () => void {
  const timers = new Map<string, ReturnType<typeof setTimeout>>()

  const schedule = (languageId: string): void => {
    const timer = timers.get(languageId)
    if (timer !== undefined) {
      clearTimeout(timer)
    }
    timers.set(
      languageId,
      setTimeout(() => {
        timers.delete(languageId)
        if (monaco.editor.getModels().some((model) => model.getLanguageId() === languageId)) {
          return
        }
        const defaults =
          languageId === 'typescript'
            ? monaco.typescript.typescriptDefaults
            : monaco.typescript.javascriptDefaults
        // Each language owns its worker; resetting options releases only the idle one.
        defaults.setCompilerOptions(defaults.getCompilerOptions())
      }, delayMs)
    )
  }

  const subscriptions = [
    monaco.editor.onWillDisposeModel((model) => {
      const languageId = model.getLanguageId()
      if (TS_LANGUAGE_IDS.has(languageId)) {
        schedule(languageId)
      }
    }),
    monaco.editor.onDidChangeModelLanguage(({ model, oldLanguage }) => {
      if (TS_LANGUAGE_IDS.has(oldLanguage) && oldLanguage !== model.getLanguageId()) {
        schedule(oldLanguage)
      }
    })
  ]
  return () => {
    for (const timer of timers.values()) {
      clearTimeout(timer)
    }
    timers.clear()
    for (const subscription of subscriptions) {
      subscription.dispose()
    }
  }
}
