import type * as Monaco from 'monaco-editor'
import { vi } from 'vitest'
import type {
  LspRequestParams,
  LspRequestResult,
  LspServerPushEvent,
  LspSessionStatusSnapshot,
  LspSyncDocumentParams
} from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  LOCAL_LSP_HOST_ROUTE,
  type LspEventListener,
  type LspRequestCallOptions,
  type LspRuntimeClient
} from '../../../../runtime/lsp/lsp-runtime-client'
import type { HostRoute } from '../../../../runtime/rpc/targets/runtime-client-target'
import type { MonacoLspBridgeApi } from './monaco-lsp-capability-registry'
import { withFixtureLspDocuments } from './lsp-document-sync-fixture'

type FakeUri = { toString: () => string; fsPath: string; scheme: string; path: string }

export { makeTestLspSession } from './lsp-document-sync-fixture'

export function makeFakeMonacoUri(raw: string): Monaco.Uri {
  const uri: FakeUri = {
    scheme: raw.startsWith('vscode-remote:') ? 'vscode-remote' : 'file',
    path: raw,
    fsPath: raw,
    toString: () => raw
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: lightweight URI test double implements the subset of Monaco.Uri consumed by LSP bridge unit tests
  return uri as unknown as Monaco.Uri
}

export function makeFakePosition(lineNumber: number, column: number): Monaco.Position {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: lightweight Position test double for headless Node unit tests
  return { lineNumber, column } as Monaco.Position
}

export function makeFakeRange(
  startLineNumber: number,
  startColumn: number,
  endLineNumber: number,
  endColumn: number
): Monaco.Range {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: lightweight Range test double for headless Node unit tests
  return { startLineNumber, startColumn, endLineNumber, endColumn } as Monaco.Range
}

export function createFakeCancellationToken() {
  let cancelled = false
  const listeners = new Set<() => void>()
  const token: Monaco.CancellationToken = {
    get isCancellationRequested() {
      return cancelled
    },
    onCancellationRequested: (listener) => {
      const fn = (): void => void listener(undefined)
      return (listeners.add(fn), { dispose: () => void listeners.delete(fn) })
    }
  }
  const cancel = (): void => ((cancelled = true), Array.from(listeners).forEach((fn) => fn()))
  return { token, cancel }
}

export function createFakeMonacoModel(
  uriStr: string,
  languageId: string,
  text: string,
  versionId = 1
) {
  let currentVersion = versionId
  let currentText = text
  let currentLang = languageId
  let disposed = false
  const contentListeners = new Set<(event: Monaco.editor.IModelContentChangedEvent) => void>()
  const languageListeners = new Set<(event: Monaco.editor.IModelLanguageChangedEvent) => void>()
  const disposeListeners = new Set<() => void>()
  const model = {
    uri: makeFakeMonacoUri(uriStr),
    getLanguageId: () => currentLang,
    getVersionId: () => currentVersion,
    getValue: () => currentText,
    getValueLength: () => currentText.length,
    getLineCount: () => currentText.split('\n').length,
    getLineLength: (lineNumber: number) => (currentText.split('\n')[lineNumber - 1] ?? '').length,
    getValueInRange: (range: Monaco.IRange) =>
      (currentText.split('\n')[range.startLineNumber - 1] ?? '').slice(
        range.startColumn - 1,
        range.endColumn - 1
      ),
    getWordUntilPosition: (pos: Monaco.IPosition) => ({
      word: 'foo',
      startColumn: Math.max(1, pos.column - 3),
      endColumn: pos.column
    }),
    getWordAtPosition: (pos: Monaco.IPosition) => ({
      word: 'greet',
      startColumn: Math.max(1, pos.column),
      endColumn: pos.column + 5
    }),
    isDisposed: () => disposed,
    onDidChangeContent: (cb: (event: Monaco.editor.IModelContentChangedEvent) => void) => (
      contentListeners.add(cb),
      { dispose: () => void contentListeners.delete(cb) }
    ),
    onDidChangeLanguage: (cb: (event: Monaco.editor.IModelLanguageChangedEvent) => void) => (
      languageListeners.add(cb),
      { dispose: () => void languageListeners.delete(cb) }
    ),
    onWillDispose: (cb: () => void) => (
      disposeListeners.add(cb),
      { dispose: () => void disposeListeners.delete(cb) }
    ),
    emitLanguage: (newLanguage: string) => {
      const oldLanguage = currentLang
      currentLang = newLanguage
      languageListeners.forEach((listener) =>
        listener({ oldLanguage, newLanguage, source: 'fixture' })
      )
    },
    emitEdit: (nextText: string, range: Monaco.IRange, inserted: string, rangeLength = 0) => {
      currentVersion += 1
      currentText = nextText
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: partial content-changed event stub for unit tests
      const event = {
        changes: [{ range, rangeLength, rangeOffset: 0, text: inserted }],
        eol: '\n',
        versionId: currentVersion
      } as Monaco.editor.IModelContentChangedEvent
      contentListeners.forEach((cb) => cb(event))
    },
    dispose: () => {
      disposed = true
      disposeListeners.forEach((cb) => cb())
    }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: lightweight ITextModel test double implements the surface used by LSP adapters
  return model as unknown as Monaco.editor.ITextModel & {
    emitEdit: typeof model.emitEdit
    emitLanguage: typeof model.emitLanguage
  }
}

export function createFakeMonacoHarness() {
  const models = new Map<string, Monaco.editor.ITextModel>()
  const markers = new Map<string, Map<string, Monaco.editor.IMarkerData[]>>()
  const providers = new Map<string, { language: string; provider: unknown; disposed: boolean }[]>()

  const register =
    (kind: string) => (sel: string | Monaco.languages.LanguageSelector, provider: unknown) => {
      const lang = typeof sel === 'object' && sel !== null && 'language' in sel ? sel.language : sel
      const entry = { language: String(lang), provider, disposed: false }
      const list = providers.get(kind) ?? []
      list.push(entry)
      providers.set(kind, list)
      return { dispose: () => void (entry.disposed = true) }
    }

  const monaco = {
    Uri: {
      parse: (value: string) => makeFakeMonacoUri(value),
      file: (value: string) => makeFakeMonacoUri(`file://${value}`)
    },
    MarkerSeverity: { Hint: 1, Info: 2, Warning: 4, Error: 8 },
    MarkerTag: { Unnecessary: 1, Deprecated: 2 },
    editor: {
      getModel: (uri: Monaco.Uri) => models.get(uri.toString()) ?? null,
      getModels: () => [...models.values()],
      getEditors: () => [],
      setModelLanguage: () => {},
      setModelMarkers: (
        m: Monaco.editor.ITextModel,
        owner: string,
        next: Monaco.editor.IMarkerData[]
      ) => {
        const uri = m.uri.toString()
        const perOwner = markers.get(uri) ?? new Map<string, Monaco.editor.IMarkerData[]>()
        markers.set(uri, perOwner)
        perOwner.set(owner, [...next])
      }
    },
    languages: {
      setLanguageConfiguration: () => ({ dispose: () => {} }),
      registerCompletionItemProvider: register('completion'),
      registerSignatureHelpProvider: register('signatureHelp'),
      registerHoverProvider: register('hover'),
      registerDefinitionProvider: register('definition'),
      registerDeclarationProvider: register('declaration'),
      registerTypeDefinitionProvider: register('typeDefinition'),
      registerImplementationProvider: register('implementation'),
      registerReferenceProvider: register('references'),
      registerDocumentHighlightProvider: register('documentHighlight'),
      registerCodeActionProvider: register('codeAction'),
      registerDocumentSymbolProvider: register('documentSymbol'),
      registerRenameProvider: register('rename'),
      registerDocumentFormattingEditProvider: register('formatting'),
      registerDocumentRangeFormattingEditProvider: register('rangeFormatting'),
      registerInlayHintsProvider: register('inlayHint'),
      registerDocumentSemanticTokensProvider: register('semanticTokensFull'),
      registerDocumentRangeSemanticTokensProvider: register('semanticTokensRange')
    }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: fake Monaco API surface for Node unit tests without loading full Monaco DOM runtime
  const typedMonaco = monaco as unknown as MonacoLspBridgeApi

  const getActiveProvider = <T>(kind: string, language: string): T | null => {
    const list = providers.get(kind) ?? []
    const active = list.filter((item) => !item.disposed && item.language === language)
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: provider kind key matches the generic provider interface registered under `kind`
    return (active.at(-1)?.provider as T) ?? null
  }

  return { monaco: typedMonaco, models, markers, providers, getActiveProvider }
}

export function createFakeLspClient(
  onRequest?: (
    params: LspRequestParams,
    options?: LspRequestCallOptions
  ) => Promise<LspRequestResult> | LspRequestResult,
  options?: {
    supportsStaleSaveVersion?: (route: HostRoute) => boolean | null
    legacySync?: boolean
    publish?: LspRuntimeClient['syncDocument']
    rejectFirstOpen?: boolean
  }
) {
  let sessions: LspSessionStatusSnapshot[] = []
  const sessionListeners = new Set<() => void>()
  const eventListeners = new Set<LspEventListener>()
  const syncedCalls: LspSyncDocumentParams[] = []
  const requestCalls: { params: LspRequestParams; options?: LspRequestCallOptions }[] = []

  const emitPush = (event: LspServerPushEvent, route: HostRoute = LOCAL_LSP_HOST_ROUTE): void => {
    if (event.type === 'sessionStatus') {
      sessions = [
        ...sessions.filter((s) => s.sessionKey !== event.session.sessionKey),
        event.session
      ]
      sessionListeners.forEach((fn) => fn())
    } else if (event.type === 'capabilitiesChanged') {
      const dyn = event.dynamicCapabilities
      sessions = sessions.map((s) =>
        s.sessionKey === event.sessionKey ? { ...s, dynamicCapabilities: dyn } : s
      )
      sessionListeners.forEach((fn) => fn())
    }
    eventListeners.forEach((fn) => fn(event, route))
  }

  const addListener = (l: LspEventListener): (() => void) => (
    eventListeners.add(l),
    () => void eventListeners.delete(l)
  )

  const client: LspRuntimeClient = withFixtureLspDocuments(
    {
      ...(options?.legacySync ? { supportsPerServerDocumentSync: () => false } : {}),
      ensureSession: vi.fn(async () => ({ sessions })),
      syncDocument: async (_route, params) => {
        syncedCalls.push(params)
        const live = sessions.filter(({ state }) => state === 'ready' || state === 'indexing')
        return { syncedSessions: live.map((session) => session.sessionKey) }
      },
      request: vi.fn(async (_route, params, options) => {
        requestCalls.push({ params, options })
        return onRequest ? await onRequest(params, options) : { responses: [] }
      }),
      notify: vi.fn(async () => ({ deliveredSessions: [] })),
      applyWorkspaceEdit: vi.fn(async () => ({
        applied: true,
        modifiedDiskPaths: [],
        createdPaths: [],
        deletedPaths: [],
        renamedPaths: []
      })),
      restartSession: vi.fn(async () => ({ restartedSessions: [] })),
      statusList: vi.fn(async () => ({ sessions })),
      readExternalDefinition: vi.fn(async (_route, p) => ({
        filePath: p.filePath,
        content: '',
        isBinary: false,
        readOnly: true as const
      })),
      ensureEventStream: vi.fn(async () => undefined),
      disconnectEventStream: vi.fn(),
      subscribeEvents: addListener,
      onDiagnostics: (l) => addListener((ev, r) => ev.type === 'diagnostics' && l(ev, r)),
      onSessionStatus: (l) => addListener((ev, r) => ev.type === 'sessionStatus' && l(ev, r)),
      onProgress: (l) => addListener((ev, r) => ev.type === 'progress' && l(ev, r)),
      onCapabilitiesChanged: (l) =>
        addListener((ev, r) => ev.type === 'capabilitiesChanged' && l(ev, r)),
      onRefresh: (l) => addListener((ev, r) => ev.type === 'refresh' && l(ev, r)),
      onLogMessage: (l) => addListener((ev, r) => ev.type === 'logMessage' && l(ev, r)),
      getSessionsForScope: () => sessions,
      subscribeSessions: (l) => (sessionListeners.add(l), () => void sessionListeners.delete(l)),
      supportsStaleSaveVersion: options?.supportsStaleSaveVersion ?? (() => true),
      dispose: vi.fn()
    },
    options?.rejectFirstOpen,
    options?.publish
  )

  const setSessions = (next: LspSessionStatusSnapshot[]): void => {
    sessions = next
    sessionListeners.forEach((fn) => fn())
  }
  const confirmDocument = (filePath: string, languageId: string, version = 1): number =>
    client.trackOpenDocument(LOCAL_LSP_HOST_ROUTE, {
      filePath,
      languageId,
      documentUri: `file://${filePath}`,
      version
    })
  return { client, syncedCalls, requestCalls, emitPush, setSessions, confirmDocument }
}
