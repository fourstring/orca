import type * as Monaco from 'monaco-editor'
import { describe, expect, it, vi } from 'vitest'
import type { LspSessionStatusSnapshot } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { AppState } from '../../../../store/types'
import { triggerMonacoReferencesOrCodebaseSearch } from '../../../../components/editor/monaco/monaco-codebase-search'
import {
  LspExternalDefinitionAllowanceCache,
  type LspModelContext
} from '../monaco-bridge/lsp-model-context-store'
import { MonacoLspCapabilityRegistry } from '../monaco-bridge/monaco-lsp-capability-registry'
import {
  createFakeLspClient,
  createFakeMonacoHarness,
  createFakeMonacoModel,
  makeFakeMonacoUri
} from '../monaco-bridge/monaco-lsp-bridge-test-harness'
import { LOCAL_LSP_HOST_ROUTE } from '../../../../runtime/lsp/lsp-runtime-client'
import { createOrcaCodeEditorOpener } from './orca-code-editor-opener'
import {
  installOrcaPeekModelReferenceService,
  OrcaPeekModelReferenceService,
  type InternalStandaloneTextModelService,
  type MonacoTextModelReference,
  type PeekModelHostApi
} from './orca-peek-model-reference-service'

const WORKSPACE_ROOT = '/Users/dev/project'
const SOURCE_FILE = `${WORKSPACE_ROOT}/src/main.ts`
const SIBLING_FILE = `${WORKSPACE_ROOT}/src/types.ts`
const EXTERNAL_FILE = '/usr/local/lib/node_modules/@acme/sdk/types.d.ts'

function createPeekMonacoHost(): {
  host: PeekModelHostApi
  models: Map<string, Monaco.editor.ITextModel>
  editors: Monaco.editor.ICodeEditor[]
} {
  const models = new Map<string, Monaco.editor.ITextModel>()
  const editors: Monaco.editor.ICodeEditor[] = []
  const host: PeekModelHostApi = {
    editor: {
      getModel: (uri) => models.get(uri.toString()) ?? null,
      createModel: (value, language, uri) => {
        const uriStr = uri?.toString() ?? 'inmemory://model/1'
        const model = createFakeMonacoModel(uriStr, language ?? 'plaintext', value)
        const originalDispose = model.dispose.bind(model)
        model.dispose = () => {
          models.delete(uriStr)
          originalDispose()
        }
        models.set(uriStr, model)
        return model
      },
      getEditors: () => editors
    }
  }
  return { host, models, editors }
}

function stubAs<T>(value: unknown): T {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: unit tests stub only the subset of Monaco/store methods exercised under test.
  return value as T
}

function createMinimalAppState(overrides?: Partial<AppState>): AppState {
  return stubAs<AppState>({
    activeWorktreeId: 'wt-1',
    repos: [{ id: 'repo-1', path: WORKSPACE_ROOT, displayName: 'project' }],
    worktreesByRepo: {
      'repo-1': [
        {
          id: 'wt-1',
          repoId: 'repo-1',
          path: WORKSPACE_ROOT,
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
        id: SOURCE_FILE,
        filePath: SOURCE_FILE,
        relativePath: 'src/main.ts',
        worktreeId: 'wt-1',
        language: 'typescript',
        isDirty: false,
        mode: 'edit'
      }
    ],
    openFile: vi.fn((file: { filePath: string }) => file.filePath),
    setPendingEditorReveal: vi.fn(),
    setMarkdownViewMode: vi.fn(),
    ...overrides
  })
}

describe('OrcaPeekModelReferenceService', () => {
  it('returns an immortal non-disposing reference for already-open live models', async () => {
    const { host, models } = createPeekMonacoHost()
    const uri = makeFakeMonacoUri(`file://${SOURCE_FILE}`)
    const liveModel = host.editor.createModel('export const a = 1', 'typescript', uri)
    const loadText = vi.fn()

    const service = new OrcaPeekModelReferenceService({ monaco: host, loadText })
    const ref = await service.createModelReference(uri)

    expect(ref.object.textEditorModel).toBe(liveModel)
    expect(ref.object.isReadonly()).toBe(false)
    expect(loadText).not.toHaveBeenCalled()

    ref.dispose()
    expect(liveModel.isDisposed()).toBe(false)
    expect(models.has(uri.toString())).toBe(true)
  })

  it('ref-counts temporary unopened models, coalesces concurrent loads, and disposes on last release', async () => {
    const { host, models } = createPeekMonacoHost()
    const uri = makeFakeMonacoUri(`file://${EXTERNAL_FILE}`)
    const loadText = vi.fn(async () => ({
      text: 'export interface SdkConfig { token: string }',
      languageId: 'typescript',
      readOnly: true as const
    }))

    const service = new OrcaPeekModelReferenceService({ monaco: host, loadText })
    const [ref1, ref2] = await Promise.all([
      service.createModelReference(uri),
      service.createModelReference(uri)
    ])

    expect(loadText).toHaveBeenCalledTimes(1)
    expect(ref1.object.textEditorModel).toBe(ref2.object.textEditorModel)
    expect(ref1.object.isReadonly()).toBe(true)
    expect(service.getActivePeekRefCount(uri.toString())).toBe(2)

    const tempModel = ref1.object.textEditorModel
    // Double dispose on ref1 must be idempotent and only decrement once.
    ref1.dispose()
    ref1.dispose()
    expect(service.getActivePeekRefCount(uri.toString())).toBe(1)
    expect(tempModel.isDisposed()).toBe(false)

    // Final release immediately disposes the temporary model.
    ref2.dispose()
    expect(service.getActivePeekRefCount(uri.toString())).toBe(0)
    expect(service.getTrackedPeekModelCount()).toBe(0)
    expect(tempModel.isDisposed()).toBe(true)
    expect(models.has(uri.toString())).toBe(false)
  })

  it('keeps the temporary model alive if a real editor attached to it before last release', async () => {
    const { host, editors } = createPeekMonacoHost()
    const uri = makeFakeMonacoUri(`file://${SIBLING_FILE}`)
    const service = new OrcaPeekModelReferenceService({
      monaco: host,
      loadText: async () => ({
        text: 'export type Id = string',
        languageId: 'typescript',
        readOnly: true
      })
    })

    const ref = await service.createModelReference(uri)
    const tempModel = ref.object.textEditorModel

    // Simulate a real tab editor attaching to the same model while Peek is open.
    editors.push(
      stubAs<Monaco.editor.ICodeEditor>({
        getModel: () => tempModel,
        getDomNode: () => ({ closest: () => null })
      })
    )

    ref.dispose()
    expect(tempModel.isDisposed()).toBe(false)
    expect(service.getTrackedPeekModelCount()).toBe(0)
  })

  it('disposes the temporary model when only an embedded Peek preview widget references it', async () => {
    const { host, editors } = createPeekMonacoHost()
    const uri = makeFakeMonacoUri(`file://${SIBLING_FILE}`)
    const service = new OrcaPeekModelReferenceService({
      monaco: host,
      loadText: async () => ({
        text: 'export type Id = string',
        languageId: 'typescript',
        readOnly: true
      })
    })

    const ref = await service.createModelReference(uri)
    const tempModel = ref.object.textEditorModel

    // Embedded Peek preview editor inside .peekview-widget must not keep the temporary model alive.
    editors.push(
      stubAs<Monaco.editor.ICodeEditor>({
        getModel: () => tempModel,
        getDomNode: () => ({
          closest: (sel: string) => (sel.includes('.peekview-widget') ? {} : null)
        })
      })
    )

    ref.dispose()
    expect(tempModel.isDisposed()).toBe(true)
  })

  it('installs cleanly on a Monaco text model service and restores on dispose', async () => {
    const { host } = createPeekMonacoHost()
    const originalCreate = vi.fn(
      async (_resource: Monaco.Uri): Promise<MonacoTextModelReference> => {
        throw new Error('Model not found')
      }
    )
    const fakeService: InternalStandaloneTextModelService = {
      createModelReference: originalCreate
    }

    const disposable = installOrcaPeekModelReferenceService(host, {
      textModelService: fakeService,
      loadText: async () => ({
        text: 'export const x = 1',
        languageId: 'typescript',
        readOnly: true
      })
    })

    const uri = makeFakeMonacoUri(`file://${SIBLING_FILE}`)
    const ref = await fakeService.createModelReference!(uri)
    expect(ref.object.textEditorModel.getValue()).toBe('export const x = 1')
    ref.dispose()

    disposable.dispose()
    expect(fakeService.createModelReference).not.toBeUndefined()
    await expect(fakeService.createModelReference!(uri)).rejects.toThrow('Model not found')
  })
})

describe('OrcaCodeEditorOpener & external allowance gating', () => {
  const sourceContext: LspModelContext = {
    route: LOCAL_LSP_HOST_ROUTE,
    worktree: WORKSPACE_ROOT,
    filePath: SOURCE_FILE,
    languageId: 'typescript',
    documentUri: `file://${SOURCE_FILE}`
  }

  function createSourceEditor(uriStr = `file://${SOURCE_FILE}`) {
    const model = createFakeMonacoModel(uriStr, 'typescript', 'const x = 1\nconst y = 2')
    const setSelection = vi.fn()
    const revealRangeInCenter = vi.fn()
    const setPosition = vi.fn()
    const revealPositionInCenter = vi.fn()
    const focus = vi.fn()
    return {
      editor: stubAs<Monaco.editor.ICodeEditor>({
        getModel: () => model,
        setSelection,
        revealRangeInCenter,
        setPosition,
        revealPositionInCenter,
        focus
      }),
      setSelection,
      revealRangeInCenter,
      setPosition,
      revealPositionInCenter,
      focus
    }
  }

  it('reveals same-model jumps directly in the source editor', () => {
    const state = createMinimalAppState()
    const source = createSourceEditor()
    const opener = createOrcaCodeEditorOpener({
      getState: () => state,
      resolveModelContext: () => sourceContext,
      getAllowanceCache: () => new LspExternalDefinitionAllowanceCache()
    })

    const range = { startLineNumber: 2, startColumn: 7, endLineNumber: 2, endColumn: 8 }
    const handled = opener.openCodeEditor(
      source.editor,
      makeFakeMonacoUri(`file://${SOURCE_FILE}`),
      range
    )

    expect(handled).toBe(true)
    expect(source.setSelection).toHaveBeenCalledWith(range)
    expect(source.revealRangeInCenter).toHaveBeenCalledWith(range, 1)
    expect(source.focus).toHaveBeenCalledTimes(1)
    expect(state.openFile).not.toHaveBeenCalled()
  })

  it('opens in-workspace targets via openFile and sets pendingEditorReveal', () => {
    const state = createMinimalAppState()
    const source = createSourceEditor()
    const opener = createOrcaCodeEditorOpener({
      getState: () => state,
      resolveModelContext: () => sourceContext,
      getAllowanceCache: () => new LspExternalDefinitionAllowanceCache()
    })

    const handled = opener.openCodeEditor(
      source.editor,
      makeFakeMonacoUri(`file://${SIBLING_FILE}`),
      {
        startLineNumber: 12,
        startColumn: 14,
        endLineNumber: 12,
        endColumn: 22
      }
    )

    expect(handled).toBe(true)
    expect(state.openFile).toHaveBeenCalledWith(
      expect.objectContaining({
        filePath: SIBLING_FILE,
        relativePath: 'src/types.ts',
        worktreeId: 'wt-1',
        language: 'typescript',
        mode: 'edit'
      }),
      expect.objectContaining({ focusEditor: true })
    )
    expect(state.setPendingEditorReveal).toHaveBeenLastCalledWith({
      filePath: SIBLING_FILE,
      fileId: SIBLING_FILE,
      line: 12,
      column: 14,
      matchLength: 8
    })
  })

  it('reuses existing Windows forward-slash open tab paths and matches workspaceRoot separators on navigation', () => {
    const winRoot = 'C:/Users/dev/repo'
    const winMain = 'C:/Users/dev/repo/src/main.rs'
    const winHelper = 'C:/Users/dev/repo/src/helper.rs'
    const openFile = vi.fn((file: { filePath: string }) => file.filePath)
    const setPendingEditorReveal = vi.fn()
    const state = stubAs<AppState>({
      activeWorktreeId: 'wt-win',
      openFiles: [
        {
          id: winMain,
          filePath: winMain,
          relativePath: 'src/main.rs',
          worktreeId: 'wt-win',
          language: 'rust',
          mode: 'edit',
          isDirty: false
        }
      ],
      worktreesByRepo: {
        'repo-win': [{ id: 'wt-win', path: winRoot }]
      },
      openFile,
      setPendingEditorReveal
    })
    const helperContext: LspModelContext = {
      route: LOCAL_LSP_HOST_ROUTE,
      worktree: winRoot,
      filePath: winHelper,
      languageId: 'rust',
      documentUri: 'file:///c:/Users/dev/repo/src/helper.rs'
    }
    const source = createSourceEditor('file:///c:/Users/dev/repo/src/helper.rs')
    const opener = createOrcaCodeEditorOpener({
      getState: () => state,
      resolveModelContext: () => helperContext,
      getAllowanceCache: () => new LspExternalDefinitionAllowanceCache()
    })

    expect(
      opener.openCodeEditor(
        source.editor,
        makeFakeMonacoUri('file:///c%3A/Users/dev/repo/src/main.rs'),
        {
          lineNumber: 4,
          column: 10
        }
      )
    ).toBe(true)
    expect(openFile).toHaveBeenCalledWith(
      expect.objectContaining({
        filePath: winMain,
        relativePath: 'src/main.rs',
        worktreeId: 'wt-win'
      }),
      expect.objectContaining({ focusEditor: true })
    )

    expect(
      opener.openCodeEditor(
        source.editor,
        makeFakeMonacoUri('file:///c%3A/Users/dev/repo/src/other.rs'),
        {
          lineNumber: 1,
          column: 1
        }
      )
    ).toBe(true)
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({
        filePath: 'C:/Users/dev/repo/src/other.rs',
        relativePath: 'src/other.rs',
        worktreeId: 'wt-win'
      }),
      expect.objectContaining({ focusEditor: true })
    )
  })

  it('reuses existing macOS NFD open tabs when LSP returns NFC URIs without merging distinct Linux case paths', () => {
    const posixRoot = '/Users/dev/repo'
    const nfdOpenPath = '/Users/dev/repo/src/cafe\u0301.rs'
    const nfcTargetUri = 'file:///Users/dev/repo/src/caf%C3%A9.rs'
    const openFile = vi.fn((file: { filePath: string }) => file.filePath)
    const setPendingEditorReveal = vi.fn()
    const state = stubAs<AppState>({
      activeWorktreeId: 'wt-posix',
      openFiles: [
        {
          id: nfdOpenPath,
          filePath: nfdOpenPath,
          relativePath: 'src/cafe\u0301.rs',
          worktreeId: 'wt-posix',
          language: 'rust',
          mode: 'edit',
          isDirty: false
        },
        {
          id: '/Users/dev/repo/src/Foo.rs',
          filePath: '/Users/dev/repo/src/Foo.rs',
          relativePath: 'src/Foo.rs',
          worktreeId: 'wt-posix',
          language: 'rust',
          mode: 'edit',
          isDirty: false
        }
      ],
      worktreesByRepo: {
        'repo-posix': [{ id: 'wt-posix', path: posixRoot }]
      },
      openFile,
      setPendingEditorReveal
    })
    const sourceContextPosix: LspModelContext = {
      route: LOCAL_LSP_HOST_ROUTE,
      worktree: posixRoot,
      filePath: '/Users/dev/repo/src/main.rs',
      languageId: 'rust',
      documentUri: 'file:///Users/dev/repo/src/main.rs'
    }
    const source = createSourceEditor('file:///Users/dev/repo/src/main.rs')
    const opener = createOrcaCodeEditorOpener({
      getState: () => state,
      resolveModelContext: () => sourceContextPosix,
      getAllowanceCache: () => new LspExternalDefinitionAllowanceCache()
    })

    expect(
      opener.openCodeEditor(source.editor, makeFakeMonacoUri(nfcTargetUri), {
        lineNumber: 2,
        column: 1
      })
    ).toBe(true)
    expect(openFile).toHaveBeenCalledWith(
      expect.objectContaining({
        filePath: nfdOpenPath,
        relativePath: 'src/cafe\u0301.rs'
      }),
      expect.objectContaining({ focusEditor: true })
    )

    expect(
      opener.openCodeEditor(source.editor, makeFakeMonacoUri('file:///Users/dev/repo/src/foo.rs'), {
        lineNumber: 1,
        column: 1
      })
    ).toBe(true)
    expect(openFile).toHaveBeenLastCalledWith(
      expect.objectContaining({
        filePath: '/Users/dev/repo/src/foo.rs',
        relativePath: 'src/foo.rs'
      }),
      expect.objectContaining({ focusEditor: true })
    )
  })

  it('denies outside-workspace targets without a valid allowance and opens read-only when allowed', () => {
    let now = 1_000
    const allowanceCache = new LspExternalDefinitionAllowanceCache(() => now)
    const state = createMinimalAppState()
    const source = createSourceEditor()
    const opener = createOrcaCodeEditorOpener({
      getState: () => state,
      resolveModelContext: () => sourceContext,
      getAllowanceCache: () => allowanceCache
    })

    // Denied with no allowance.
    expect(
      opener.openCodeEditor(source.editor, makeFakeMonacoUri(`file://${EXTERNAL_FILE}`), {
        lineNumber: 5,
        column: 3
      })
    ).toBe(false)
    expect(state.openFile).not.toHaveBeenCalled()

    // Allowed with a valid host-minted allowance -> opens read-only with allowance token.
    allowanceCache.recordAllowances([
      {
        token: 'tok-valid-123',
        executionHostId: 'local',
        filePath: EXTERNAL_FILE,
        serverId: 'vtsls',
        expiresAt: now + 60_000
      }
    ])
    expect(
      opener.openCodeEditor(source.editor, makeFakeMonacoUri(`file://${EXTERNAL_FILE}`), {
        lineNumber: 5,
        column: 3
      })
    ).toBe(true)
    expect(state.openFile).toHaveBeenCalledWith(
      expect.objectContaining({
        filePath: EXTERNAL_FILE,
        relativePath: EXTERNAL_FILE,
        readOnly: true,
        lspExternalDefinitionToken: 'tok-valid-123',
        mode: 'edit'
      }),
      expect.objectContaining({ focusEditor: true })
    )
    expect(state.setPendingEditorReveal).toHaveBeenLastCalledWith({
      filePath: EXTERNAL_FILE,
      fileId: EXTERNAL_FILE,
      line: 5,
      column: 3,
      matchLength: 0
    })

    // Denied once expired.
    now += 61_000
    expect(
      opener.openCodeEditor(source.editor, makeFakeMonacoUri(`file://${EXTERNAL_FILE}`), {
        lineNumber: 5,
        column: 3
      })
    ).toBe(false)
  })
})

describe('triggerMonacoReferencesOrCodebaseSearch', () => {
  const readySession: LspSessionStatusSnapshot = {
    sessionKey: `local|${WORKSPACE_ROOT}|vtsls`,
    serverId: 'vtsls',
    displayName: 'TypeScript',
    languageIds: ['typescript'],
    state: 'ready',
    projectRoot: WORKSPACE_ROOT,
    executionHostId: 'local',
    trustedWorkspace: true,
    capabilities: { referencesProvider: true }
  }

  it('triggers semantic LSP reference search when provider is active and returns references', async () => {
    const monacoHarness = createFakeMonacoHarness()
    const lspHarness = createFakeLspClient(() => ({
      responses: [
        {
          serverId: 'vtsls',
          sessionKey: readySession.sessionKey,
          result: [
            {
              uri: `file://${SIBLING_FILE}`,
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }
            }
          ]
        }
      ]
    }))
    const registry = new MonacoLspCapabilityRegistry({
      monaco: monacoHarness.monaco,
      client: lspHarness.client
    })
    const model = createFakeMonacoModel(`file://${SOURCE_FILE}`, 'typescript', 'const greet = 1')
    registry.registerModelContext(model.uri.toString(), {
      route: LOCAL_LSP_HOST_ROUTE,
      worktree: WORKSPACE_ROOT,
      filePath: SOURCE_FILE,
      languageId: 'typescript',
      monacoLanguageId: 'typescript',
      documentUri: `file://${SOURCE_FILE}`
    })
    lspHarness.setSessions([readySession])
    lspHarness.confirmDocument(SOURCE_FILE, 'typescript')

    const trigger = vi.fn()
    const fallbackSearch = vi.fn()
    const result = await triggerMonacoReferencesOrCodebaseSearch(
      {
        getModel: () => model,
        getSelection: () => ({
          startLineNumber: 1,
          startColumn: 7,
          endLineNumber: 1,
          endColumn: 7,
          isEmpty: () => true
        }),
        getPosition: () => ({ lineNumber: 1, column: 7 }),
        getAction: () => null,
        trigger
      },
      fallbackSearch,
      { registry }
    )

    expect(result).toBe('lsp-references')
    expect(trigger).toHaveBeenCalledWith(
      'orca.lsp',
      'editor.action.referenceSearch.trigger',
      undefined
    )
    expect(fallbackSearch).not.toHaveBeenCalled()
    registry.dispose()
  })

  it('falls back to text codebase search when LSP references return empty or no provider is active', async () => {
    const monacoHarness = createFakeMonacoHarness()
    const lspHarness = createFakeLspClient(() => ({
      responses: [{ serverId: 'vtsls', sessionKey: readySession.sessionKey, result: [] }]
    }))
    const registry = new MonacoLspCapabilityRegistry({
      monaco: monacoHarness.monaco,
      client: lspHarness.client
    })
    const model = createFakeMonacoModel(`file://${SOURCE_FILE}`, 'typescript', 'const greet = 1')
    registry.registerModelContext(model.uri.toString(), {
      route: LOCAL_LSP_HOST_ROUTE,
      worktree: WORKSPACE_ROOT,
      filePath: SOURCE_FILE,
      languageId: 'typescript',
      monacoLanguageId: 'typescript',
      documentUri: `file://${SOURCE_FILE}`
    })
    lspHarness.setSessions([readySession])
    lspHarness.confirmDocument(SOURCE_FILE, 'typescript')

    const runPeekRefs = vi.fn()
    const fallbackSearch = vi.fn()
    const result = await triggerMonacoReferencesOrCodebaseSearch(
      {
        getModel: () => model,
        getSelection: () => ({
          startLineNumber: 1,
          startColumn: 7,
          endLineNumber: 1,
          endColumn: 7,
          isEmpty: () => true
        }),
        getPosition: () => ({ lineNumber: 1, column: 7 }),
        getAction: (id) =>
          id === 'editor.action.referenceSearch.trigger' ? { run: runPeekRefs } : null
      },
      fallbackSearch,
      { registry }
    )

    expect(result).toBe('codebase-search')
    expect(runPeekRefs).not.toHaveBeenCalled()
    expect(fallbackSearch).toHaveBeenCalledWith('greet')
    registry.dispose()
  })

  it('never routes a local F12 jump to a same-path twin open on a remote host and rejects cross-host ambiguity', async () => {
    const state = createMinimalAppState(
      stubAs<Partial<AppState>>({
        repos: [
          { id: 'repo-remote', path: WORKSPACE_ROOT, displayName: 'project-remote' },
          { id: 'repo-local', path: WORKSPACE_ROOT, displayName: 'project-local' }
        ],
        worktreesByRepo: {
          'repo-remote': [
            {
              id: 'wt-remote',
              repoId: 'repo-remote',
              path: WORKSPACE_ROOT,
              head: 'main',
              branch: 'main',
              isMainWorktree: true,
              runtimeOwnerEnvironmentId: 'env-remote'
            }
          ],
          'repo-local': [
            {
              id: 'wt-local',
              repoId: 'repo-local',
              path: WORKSPACE_ROOT,
              head: 'main',
              branch: 'main',
              isMainWorktree: true
            }
          ]
        },
        // Remote twin appears earlier in openFiles with identical path to local file.
        openFiles: [
          {
            id: 'remote-open-1',
            filePath: SOURCE_FILE,
            relativePath: 'src/main.ts',
            worktreeId: 'wt-remote',
            runtimeEnvironmentId: 'env-remote',
            language: 'typescript',
            isDirty: false,
            mode: 'edit'
          },
          {
            id: 'local-open-1',
            filePath: SOURCE_FILE,
            relativePath: 'src/main.ts',
            worktreeId: 'wt-local',
            language: 'typescript',
            isDirty: false,
            mode: 'edit'
          }
        ]
      })
    )
    const sourceModel = createFakeMonacoModel(`file://${SOURCE_FILE}`, 'typescript', 'const a = 1')
    const sourceEditor = stubAs<Monaco.editor.ICodeEditor>({
      getModel: () => sourceModel,
      getPosition: () => ({ lineNumber: 1, column: 7 }),
      setPosition: vi.fn(),
      revealPositionInCenterIfOutsideViewport: vi.fn(),
      focus: vi.fn()
    })

    // 1. Explicit local sourceContext must open sibling on local worktree, never remote twin.
    const localOpener = createOrcaCodeEditorOpener({
      getState: () => state,
      resolveModelContext: () => ({
        route: LOCAL_LSP_HOST_ROUTE,
        worktree: WORKSPACE_ROOT,
        worktreeId: 'wt-local',
        fileId: 'local-open-1',
        filePath: SOURCE_FILE,
        languageId: 'typescript',
        documentUri: `file://${SOURCE_FILE}`
      }),
      getAllowanceCache: () => new LspExternalDefinitionAllowanceCache()
    })
    expect(
      localOpener.openCodeEditor(sourceEditor, makeFakeMonacoUri(`file://${SIBLING_FILE}`), {
        lineNumber: 3,
        column: 2
      })
    ).toBe(true)
    expect(state.openFile).toHaveBeenCalledWith(
      expect.objectContaining({
        filePath: SIBLING_FILE,
        worktreeId: 'wt-local',
        runtimeEnvironmentId: null
      }),
      expect.objectContaining({ suppressActiveRuntimeFallback: true })
    )

    // 2. Without sourceContext, ambiguous local + remote openFiles with same path must be denied.
    vi.mocked(state.openFile).mockClear()
    const ambiguousOpener = createOrcaCodeEditorOpener({
      getState: () => state,
      resolveModelContext: () => null,
      getAllowanceCache: () => new LspExternalDefinitionAllowanceCache()
    })
    expect(
      ambiguousOpener.openCodeEditor(sourceEditor, makeFakeMonacoUri(`file://${SIBLING_FILE}`), {
        lineNumber: 3,
        column: 2
      })
    ).toBe(false)
    expect(state.openFile).not.toHaveBeenCalled()
  })
})
