import type * as Monaco from 'monaco-editor'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import type { LspSessionStatusSnapshot } from '../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { LOCAL_LSP_HOST_ROUTE } from '../../../runtime/lsp/lsp-runtime-client'
import type { AppState } from '../../../store/types'
import {
  LspExternalDefinitionAllowanceCache,
  type LspModelContext
} from '../lsp/monaco-bridge/lsp-model-context-store'
import {
  createFakeLspClient,
  createFakeMonacoModel,
  makeFakeMonacoUri
} from '../lsp/monaco-bridge/monaco-lsp-bridge-test-harness'
import {
  MonacoLspCapabilityRegistry,
  resetMonacoLspCapabilityRegistryForTesting,
  setMonacoLspCapabilityRegistryForTesting
} from '../lsp/monaco-bridge/monaco-lsp-capability-registry'
import { createOrcaCodeEditorOpener } from '../lsp/workbench/orca-code-editor-opener'
import { attachDiffSnapshotModelToLsp } from '../lsp/diff-projection/diff-snapshot-shadow-document'
import { installMonacoCodeNavigation } from './monaco-code-navigation'
import { rememberCrossFileTarget } from './monaco-navigation-context'

const navigationMocks = vi.hoisted(() => ({
  resolveSymbolDefinitions: vi.fn(),
  resolveSymbolReferences: vi.fn(),
  resolveSymbolHoverPreview: vi.fn(),
  findAllDefinitionsInText: vi.fn(),
  isIdentifierAtPosition: vi.fn(),
  collectDocumentHighlightsForSymbol: vi.fn(),
  findDocumentHighlightAtPosition: vi.fn(),
  findLinkedJsxTagRangesInText: vi.fn(),
  storeOpenFile: vi.fn(),
  storeSetPendingEditorReveal: vi.fn(),
  storeSetMarkdownViewMode: vi.fn()
}))

vi.mock('@/store/index', () => ({
  useAppStore: {
    getState: () => ({
      activeWorktreeId: 'wt-1',
      repos: [{ id: 'repo-1', path: '/repo', displayName: 'repo' }],
      worktreesByRepo: {
        'repo-1': [
          {
            id: 'wt-1',
            repoId: 'repo-1',
            path: '/repo',
            head: 'main',
            branch: 'main',
            isMainWorktree: true
          }
        ]
      },
      folderWorkspaces: [],
      projectGroups: [],
      openFiles: [],
      openFile: navigationMocks.storeOpenFile,
      setPendingEditorReveal: navigationMocks.storeSetPendingEditorReveal,
      setMarkdownViewMode: navigationMocks.storeSetMarkdownViewMode
    })
  }
}))

vi.mock('./symbol-definition-resolver', () => ({
  resolveSymbolDefinitions: navigationMocks.resolveSymbolDefinitions
}))

vi.mock('./symbol-references-resolver', () => ({
  resolveSymbolReferences: navigationMocks.resolveSymbolReferences
}))

vi.mock('./symbol-hover-resolver', () => ({
  resolveSymbolHoverPreview: navigationMocks.resolveSymbolHoverPreview,
  formatHoverMarkdownBlocks: () => ['```ts\nfunction foo(): void\n```']
}))

vi.mock('./navigation-worker-client', () => ({
  findAllDefinitionsInText: navigationMocks.findAllDefinitionsInText,
  isIdentifierAtPosition: navigationMocks.isIdentifierAtPosition,
  collectDocumentHighlightsForSymbol: navigationMocks.collectDocumentHighlightsForSymbol,
  findDocumentHighlightAtPosition: navigationMocks.findDocumentHighlightAtPosition,
  findLinkedJsxTagRangesInText: navigationMocks.findLinkedJsxTagRangesInText
}))

type CapturedNavProviders = {
  opener: Monaco.editor.ICodeEditorOpener | null
  definition: Monaco.languages.DefinitionProvider | null
  references: Monaco.languages.ReferenceProvider | null
  documentSymbol: Monaco.languages.DocumentSymbolProvider | null
  hover: Monaco.languages.HoverProvider | null
  documentHighlight: Monaco.languages.DocumentHighlightProvider | null
}

function createFakeNavigationMonaco(): {
  monaco: typeof Monaco
  providers: CapturedNavProviders
} {
  const providers: CapturedNavProviders = {
    opener: null,
    definition: null,
    references: null,
    documentSymbol: null,
    hover: null,
    documentHighlight: null
  }
  const noopDisposable: Monaco.IDisposable = { dispose: () => {} }
  const monaco = {
    Uri: {
      parse: (value: string) => makeFakeMonacoUri(value),
      file: (fsPath: string) => makeFakeMonacoUri(`file://${fsPath}`)
    },
    MarkerSeverity: { Hint: 1, Info: 2, Warning: 4, Error: 8 },
    MarkerTag: { Unnecessary: 1, Deprecated: 2 },
    languages: {
      SymbolKind: {
        Function: 11,
        Method: 5,
        Class: 4,
        Interface: 10,
        Enum: 9,
        Struct: 22,
        TypeParameter: 25,
        Module: 1,
        Property: 6,
        Constant: 13,
        Variable: 12
      },
      DocumentHighlightKind: { Text: 0, Read: 1, Write: 2 },
      registerDefinitionProvider: (
        _languages: unknown,
        provider: Monaco.languages.DefinitionProvider
      ) => {
        providers.definition = provider
        return noopDisposable
      },
      registerReferenceProvider: (
        _languages: unknown,
        provider: Monaco.languages.ReferenceProvider
      ) => {
        providers.references = provider
        return noopDisposable
      },
      registerDocumentSymbolProvider: (
        _languages: unknown,
        provider: Monaco.languages.DocumentSymbolProvider
      ) => {
        providers.documentSymbol = provider
        return noopDisposable
      },
      registerHoverProvider: (_languages: unknown, provider: Monaco.languages.HoverProvider) => {
        providers.hover = provider
        return noopDisposable
      },
      registerDocumentHighlightProvider: (
        _languages: unknown,
        provider: Monaco.languages.DocumentHighlightProvider
      ) => {
        providers.documentHighlight = provider
        return noopDisposable
      },
      registerLinkedEditingRangeProvider: () => noopDisposable,
      registerCompletionItemProvider: () => noopDisposable,
      registerSignatureHelpProvider: () => noopDisposable,
      registerDeclarationProvider: () => noopDisposable,
      registerTypeDefinitionProvider: () => noopDisposable,
      registerImplementationProvider: () => noopDisposable,
      registerCodeActionProvider: () => noopDisposable,
      registerRenameProvider: () => noopDisposable,
      registerDocumentFormattingEditProvider: () => noopDisposable,
      registerDocumentRangeFormattingEditProvider: () => noopDisposable,
      registerInlayHintsProvider: () => noopDisposable,
      registerDocumentSemanticTokensProvider: () => noopDisposable,
      registerDocumentRangeSemanticTokensProvider: () => noopDisposable,
      registerCodeLensProvider: () => noopDisposable
    },
    editor: {
      registerEditorOpener: (opener: Monaco.editor.ICodeEditorOpener) => {
        providers.opener = opener
        return noopDisposable
      },
      getModel: () => null,
      getModels: () => [],
      setModelMarkers: () => {},
      getModelMarkers: () => []
    }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test harness implements every Monaco API invoked by installMonacoCodeNavigation and MonacoLspCapabilityRegistry.
  return { monaco: monaco as unknown as typeof Monaco, providers }
}

const CANCELLATION_TOKEN: Monaco.CancellationToken = {
  isCancellationRequested: false,
  onCancellationRequested: () => ({ dispose: () => {} })
}

const FILE_PATH = '/repo/src/index.ts'
const FILE_URI = `file://${FILE_PATH}`
const SIBLING_PATH = '/repo/src/other.ts'
const SIBLING_URI = `file://${SIBLING_PATH}`
const EXTERNAL_PATH = '/usr/lib/node_modules/@types/pkg/index.d.ts'
const EXTERNAL_URI = `file://${EXTERNAL_PATH}`

function createModel(): Monaco.editor.ITextModel {
  const source = 'export function foo() { return foo() }'
  const base = createFakeMonacoModel(FILE_URI, 'typescript', source)
  const lines = source.split('\n')
  const patched = Object.assign(base, {
    getLineContent: (lineNumber: number) => lines[lineNumber - 1] ?? '',
    getWordAtPosition: (position: Monaco.IPosition) => {
      const line = lines[position.lineNumber - 1] ?? ''
      const idx = Math.max(0, Math.min(position.column - 1, line.length))
      let start = idx
      while (start > 0 && /[A-Za-z0-9_$]/.test(line[start - 1] ?? '')) {
        start -= 1
      }
      let end = idx
      while (end < line.length && /[A-Za-z0-9_$]/.test(line[end] ?? '')) {
        end += 1
      }
      const word = line.slice(start, end)
      return word ? { word, startColumn: start + 1, endColumn: end + 1 } : null
    }
  })
  return patched
}

function createLspContext(): LspModelContext {
  return {
    route: LOCAL_LSP_HOST_ROUTE,
    worktree: 'wt-1',
    filePath: FILE_PATH,
    languageId: 'typescript',
    documentUri: FILE_URI,
    modelUri: FILE_URI
  }
}

function makeFakePosition(lineNumber: number, column: number): Monaco.Position {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: navigation providers only read lineNumber/column on Position.
  return { lineNumber, column } as unknown as Monaco.Position
}

function makeSession(
  state: LspSessionStatusSnapshot['state'],
  capabilities: Record<string, unknown>
): LspSessionStatusSnapshot {
  return {
    sessionKey: 'local|/repo|vtsls',
    serverId: 'vtsls',
    displayName: 'vtsls',
    languageIds: ['typescript'],
    state,
    projectRoot: '/repo',
    executionHostId: LOCAL_EXECUTION_HOST_ID,
    trustedWorkspace: true,
    capabilities
  }
}

const FULL_NAV_CAPABILITIES = {
  definitionProvider: true,
  referencesProvider: true,
  documentSymbolProvider: true,
  hoverProvider: true,
  documentHighlightProvider: true
}

describe('LSP and zero-daemon tree-sitter navigation coexistence', () => {
  let disposeNavigation: (() => void) | null = null

  beforeEach(() => {
    vi.clearAllMocks()
    navigationMocks.resolveSymbolDefinitions.mockResolvedValue([
      {
        filePath: FILE_PATH,
        relativePath: 'src/index.ts',
        line: 1,
        column: 17,
        endLine: 1,
        endColumn: 20
      }
    ])
    navigationMocks.resolveSymbolReferences.mockResolvedValue([
      {
        filePath: FILE_PATH,
        relativePath: 'src/index.ts',
        line: 1,
        column: 32,
        endLine: 1,
        endColumn: 35
      }
    ])
    navigationMocks.resolveSymbolHoverPreview.mockResolvedValue({
      symbolName: 'foo',
      signature: 'function foo()',
      languageId: 'typescript'
    })
    navigationMocks.findAllDefinitionsInText.mockResolvedValue([
      {
        name: 'foo',
        kind: 'function',
        line: 1,
        column: 17,
        endLine: 1,
        endColumn: 20,
        rangeStartLine: 1,
        rangeStartColumn: 1,
        rangeEndLine: 1,
        rangeEndColumn: 38,
        outlineOnly: false
      }
    ])
    navigationMocks.isIdentifierAtPosition.mockResolvedValue(true)
    navigationMocks.collectDocumentHighlightsForSymbol.mockResolvedValue([
      { line: 1, column: 17, endLine: 1, endColumn: 20, isDeclaration: true },
      { line: 1, column: 32, endLine: 1, endColumn: 35, isDeclaration: false }
    ])
  })

  afterEach(() => {
    disposeNavigation?.()
    disposeNavigation = null
    resetMonacoLspCapabilityRegistryForTesting()
  })

  it('yields all five tree-sitter navigation providers when an active ready LSP provides those capabilities', async () => {
    const { monaco, providers } = createFakeNavigationMonaco()
    const fakeLsp = createFakeLspClient()
    fakeLsp.setSessions([makeSession('ready', FULL_NAV_CAPABILITIES)])
    const registry = new MonacoLspCapabilityRegistry({
      monaco,
      client: fakeLsp.client,
      workspaceEditApplier: null
    })
    setMonacoLspCapabilityRegistryForTesting(registry)
    registry.registerModelContext(FILE_URI, createLspContext())
    fakeLsp.confirmDocument(FILE_PATH, 'typescript')

    disposeNavigation = installMonacoCodeNavigation(monaco)
    const model = createModel()
    const pos = makeFakePosition(1, 33)

    // Monaco's patched provider takes a 4th preview context the public type omits.
    const provideDef: (
      m: Monaco.editor.ITextModel,
      p: Monaco.Position,
      t: Monaco.CancellationToken,
      ctx?: { isPreview: boolean }
    ) => unknown = providers.definition!.provideDefinition

    expect(await provideDef(model, pos, CANCELLATION_TOKEN)).toBeNull()
    expect(await provideDef(model, pos, CANCELLATION_TOKEN, { isPreview: true })).toBeNull()
    expect(
      await providers.references!.provideReferences(
        model,
        pos,
        { includeDeclaration: true },
        CANCELLATION_TOKEN
      )
    ).toBeNull()
    expect(
      await providers.documentSymbol!.provideDocumentSymbols(model, CANCELLATION_TOKEN)
    ).toEqual([])
    expect(await providers.hover!.provideHover(model, pos, CANCELLATION_TOKEN)).toBeNull()
    expect(
      await providers.documentHighlight!.provideDocumentHighlights(model, pos, CANCELLATION_TOKEN)
    ).toBeNull()

    expect(navigationMocks.resolveSymbolDefinitions).not.toHaveBeenCalled()
    expect(navigationMocks.resolveSymbolReferences).not.toHaveBeenCalled()
    expect(navigationMocks.findAllDefinitionsInText).not.toHaveBeenCalled()
    expect(navigationMocks.resolveSymbolHoverPreview).not.toHaveBeenCalled()
    expect(navigationMocks.collectDocumentHighlightsForSymbol).not.toHaveBeenCalled()
  })

  it('keeps tree-sitter active as zero-daemon fallback when LSP is not ready or lacks a capability', async () => {
    const { monaco, providers } = createFakeNavigationMonaco()
    const fakeLsp = createFakeLspClient()
    // Starting session and a ready formatter-only session without navigation capabilities.
    fakeLsp.setSessions([
      makeSession('starting', FULL_NAV_CAPABILITIES),
      {
        ...makeSession('ready', { documentFormattingProvider: true }),
        sessionKey: 'local|/repo|formatter',
        serverId: 'formatter'
      }
    ])
    const registry = new MonacoLspCapabilityRegistry({
      monaco,
      client: fakeLsp.client,
      workspaceEditApplier: null
    })
    setMonacoLspCapabilityRegistryForTesting(registry)
    registry.registerModelContext(FILE_URI, createLspContext())
    fakeLsp.confirmDocument(FILE_PATH, 'typescript')

    disposeNavigation = installMonacoCodeNavigation(monaco)
    const model = createModel()
    const pos = makeFakePosition(1, 33)

    const defs = await providers.definition!.provideDefinition(model, pos, CANCELLATION_TOKEN)
    const refs = await providers.references!.provideReferences(
      model,
      pos,
      { includeDeclaration: true },
      CANCELLATION_TOKEN
    )
    const symbols = await providers.documentSymbol!.provideDocumentSymbols(
      model,
      CANCELLATION_TOKEN
    )
    const hover = await providers.hover!.provideHover(model, pos, CANCELLATION_TOKEN)
    const highlights = await providers.documentHighlight!.provideDocumentHighlights(
      model,
      pos,
      CANCELLATION_TOKEN
    )

    expect(Array.isArray(defs) && defs.length).toBe(1)
    expect(Array.isArray(refs) && refs.length).toBe(1)
    expect(Array.isArray(symbols) && symbols.length).toBe(1)
    expect(hover?.contents).toHaveLength(1)
    expect(Array.isArray(highlights) && highlights.length).toBe(2)

    // Even with a ready capable session, an unsynced Mode A document keeps tree-sitter active until sync confirms.
    fakeLsp.client.untrackOpenDocument(LOCAL_LSP_HOST_ROUTE, FILE_URI)
    fakeLsp.setSessions([makeSession('ready', FULL_NAV_CAPABILITIES)])
    const unsyncedDefs = await providers.definition!.provideDefinition(
      model,
      pos,
      CANCELLATION_TOKEN
    )
    expect(Array.isArray(unsyncedDefs) && unsyncedDefs.length).toBe(1)
  })

  it('chains tree-sitter and LSP editor openers without double-opening workspace or external targets', async () => {
    const { monaco, providers } = createFakeNavigationMonaco()
    disposeNavigation = installMonacoCodeNavigation(monaco)

    const sourceModel = createModel()
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: opener only queries getModel and getPosition on the source editor.
    const sourceEditor = {
      getModel: () => sourceModel,
      getPosition: () => makeFakePosition(1, 1)
    } as unknown as Monaco.editor.ICodeEditor

    const allowanceCache = new LspExternalDefinitionAllowanceCache(() => 1_000)
    allowanceCache.recordAllowances([
      {
        token: 'ext-tok-1',
        executionHostId: LOCAL_EXECUTION_HOST_ID,
        filePath: EXTERNAL_PATH,
        serverId: 'vtsls',
        expiresAt: 61_000
      }
    ])

    const asyncOpenFile = vi.fn().mockResolvedValue(SIBLING_PATH)
    const setPendingEditorReveal = vi.fn()
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: stub only store slices read by createOrcaCodeEditorOpener.
    const fakeState = {
      activeWorktreeId: 'wt-1',
      repos: [{ id: 'repo-1', path: '/repo', displayName: 'repo' }],
      worktreesByRepo: {
        'repo-1': [
          {
            id: 'wt-1',
            repoId: 'repo-1',
            path: '/repo',
            head: 'main',
            branch: 'main',
            isMainWorktree: true
          }
        ]
      },
      folderWorkspaces: [],
      projectGroups: [],
      openFiles: [
        {
          id: FILE_PATH,
          filePath: FILE_PATH,
          relativePath: 'src/index.ts',
          worktreeId: 'wt-1',
          language: 'typescript',
          isDirty: false,
          mode: 'edit'
        }
      ],
      openFile: asyncOpenFile,
      setPendingEditorReveal,
      setMarkdownViewMode: vi.fn()
    } as unknown as AppState

    const lspOpener = createOrcaCodeEditorOpener({
      getState: () => fakeState,
      resolveModelContext: () => createLspContext(),
      getAllowanceCache: () => allowanceCache
    })

    // 1. Pending tree-sitter cross-file target: upstream handles it, LSP opener yields.
    const tsUri = makeFakeMonacoUri('file:///repo/src/ts-target.ts')
    rememberCrossFileTarget(tsUri.toString(), {
      filePath: '/repo/src/ts-target.ts',
      relativePath: 'src/ts-target.ts',
      worktreeId: 'wt-1',
      runtimeEnvironmentId: null,
      line: 4,
      column: 2,
      matchLength: 3
    })
    navigationMocks.storeOpenFile.mockReturnValue('/repo/src/ts-target.ts')

    expect(lspOpener.openCodeEditor(sourceEditor, tsUri, { lineNumber: 4, column: 2 })).toBe(false)
    expect(
      providers.opener!.openCodeEditor(sourceEditor, tsUri, { lineNumber: 4, column: 2 })
    ).toBe(true)
    expect(navigationMocks.storeOpenFile).toHaveBeenCalledTimes(1)
    expect(asyncOpenFile).not.toHaveBeenCalled()

    // 2. LSP cross-file workspace target: upstream yields, LSP opener handles async openFile cleanly.
    const lspWorkspaceUri = makeFakeMonacoUri(SIBLING_URI)
    expect(
      providers.opener!.openCodeEditor(sourceEditor, lspWorkspaceUri, { lineNumber: 9, column: 5 })
    ).toBe(false)
    expect(
      lspOpener.openCodeEditor(sourceEditor, lspWorkspaceUri, { lineNumber: 9, column: 5 })
    ).toBe(true)
    await Promise.resolve()
    expect(asyncOpenFile).toHaveBeenCalledTimes(1)
    expect(setPendingEditorReveal).toHaveBeenCalledWith(
      expect.objectContaining({ filePath: SIBLING_PATH, line: 9, column: 5 })
    )

    // 3. LSP external read-only definition target: upstream yields, LSP opener opens read-only with token.
    asyncOpenFile.mockResolvedValueOnce(EXTERNAL_PATH)
    const externalUri = makeFakeMonacoUri(EXTERNAL_URI)
    expect(
      providers.opener!.openCodeEditor(sourceEditor, externalUri, { lineNumber: 12, column: 1 })
    ).toBe(false)
    expect(lspOpener.openCodeEditor(sourceEditor, externalUri, { lineNumber: 12, column: 1 })).toBe(
      true
    )
    await Promise.resolve()
    expect(asyncOpenFile).toHaveBeenLastCalledWith(
      expect.objectContaining({
        filePath: EXTERNAL_PATH,
        readOnly: true,
        lspExternalDefinitionToken: 'ext-tok-1'
      }),
      expect.objectContaining({ focusEditor: true, requireSelectionForResult: true })
    )
  })

  it('keeps tree-sitter documentSymbol on shadow diff projections that LSP does not serve while yielding interactive shadow methods only when admitted', async () => {
    const { monaco, providers } = createFakeNavigationMonaco()
    const fakeLsp = createFakeLspClient()
    fakeLsp.setSessions([
      { ...makeSession('ready', FULL_NAV_CAPABILITIES), diffSnapshotStrategy: 'shadow-sibling' }
    ])
    const registry = new MonacoLspCapabilityRegistry({ monaco, client: fakeLsp.client })
    setMonacoLspCapabilityRegistryForTesting(registry)
    disposeNavigation = installMonacoCodeNavigation(monaco)

    const shadowSource = 'export function foo() { return foo() }'
    const shadowModel = Object.assign(
      createFakeMonacoModel(
        'inmemory://diff-original/repo/src/index.ts',
        'typescript',
        shadowSource
      ),
      {
        getLineContent: (lineNumber: number) => shadowSource.split('\n')[lineNumber - 1] ?? ''
      }
    )
    const shadowAttachment = attachDiffSnapshotModelToLsp({
      model: shadowModel,
      baseContext: createLspContext(),
      snapshotIdentity: 'head-shadow',
      registry
    })

    // Shadow diff projections do not serve textDocument/documentSymbol -> tree-sitter outline stays active!
    const symbols = await providers.documentSymbol!.provideDocumentSymbols(
      shadowModel,
      CANCELLATION_TOKEN
    )
    expect(symbols).toHaveLength(1)
    expect(navigationMocks.findAllDefinitionsInText).toHaveBeenCalledTimes(1)

    // Interactive hover IS admitted on shadow-sibling -> tree-sitter hover yields to LSP.
    const pos = makeFakePosition(1, 17)
    expect(await providers.hover!.provideHover(shadowModel, pos, CANCELLATION_TOKEN)).toBeNull()
    expect(navigationMocks.resolveSymbolHoverPreview).not.toHaveBeenCalled()

    // When strategy switches to disabled, diff snapshot admits NO LSP methods -> tree-sitter serves both outline & hover.
    fakeLsp.setSessions([
      { ...makeSession('ready', FULL_NAV_CAPABILITIES), diffSnapshotStrategy: 'disabled' }
    ])
    expect(
      await providers.documentSymbol!.provideDocumentSymbols(shadowModel, CANCELLATION_TOKEN)
    ).toHaveLength(1)
    expect(await providers.hover!.provideHover(shadowModel, pos, CANCELLATION_TOKEN)).not.toBeNull()
    expect(navigationMocks.resolveSymbolHoverPreview).toHaveBeenCalledTimes(1)

    // While the route is recovering, an unopened shadow-sibling keeps tree-sitter fallback active instead of yielding.
    fakeLsp.setSessions([
      { ...makeSession('ready', FULL_NAV_CAPABILITIES), diffSnapshotStrategy: 'shadow-sibling' }
    ])
    let recovering = true
    fakeLsp.client.isHostRecovering = () => recovering
    const callSitePos = makeFakePosition(1, 33)
    expect(
      await providers.hover!.provideHover(shadowModel, callSitePos, CANCELLATION_TOKEN)
    ).not.toBeNull()
    expect(navigationMocks.resolveSymbolHoverPreview).toHaveBeenCalledTimes(2)
    recovering = false
    expect(
      await providers.hover!.provideHover(shadowModel, callSitePos, CANCELLATION_TOKEN)
    ).toBeNull()

    shadowAttachment.dispose()
    registry.dispose()
  })
})
