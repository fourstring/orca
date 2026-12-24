import type * as Monaco from 'monaco-editor'
import { describe, expect, it, vi } from 'vitest'
import { LOCAL_LSP_HOST_ROUTE } from '../../../../runtime/lsp/lsp-runtime-client'
import type { AppState } from '../../../../store/types'
import {
  LspExternalDefinitionAllowanceCache,
  type LspModelContext
} from '../monaco-bridge/lsp-model-context-store'
import {
  createFakeLspClient,
  createFakeMonacoModel,
  makeFakeMonacoUri,
  makeTestLspSession
} from '../monaco-bridge/monaco-lsp-bridge-test-harness'
import {
  CLANGD_SWITCH_SOURCE_HEADER_ACTION_ID,
  installClangdSwitchSourceHeaderAction,
  isClangdHeaderSwitchLanguage,
  switchClangdSourceHeader
} from './clangd-switch-source-header'

const WORKSPACE_ROOT = '/Users/dev/engine'
const SOURCE_FILE = `${WORKSPACE_ROOT}/src/renderer.cpp`
const HEADER_FILE = `${WORKSPACE_ROOT}/include/renderer.hpp`

function stubAs<T>(value: unknown): T {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test stubs only the Monaco/store subset exercised.
  return value as T
}

describe('clangd switchSourceHeader Monaco action', () => {
  it('recognizes C/C++/CUDA/ObjC languages and ignores non-clangd languages', () => {
    for (const lang of ['c', 'cpp', 'cuda-cpp', 'cuda', 'objective-c', 'objective-cpp']) {
      expect(isClangdHeaderSwitchLanguage(lang)).toBe(true)
    }
    expect(isClangdHeaderSwitchLanguage('rust')).toBe(false)
    expect(isClangdHeaderSwitchLanguage('typescript')).toBe(false)
  })

  it('requests textDocument/switchSourceHeader and opens counterpart via store openFile -> layout owner', async () => {
    const model = createFakeMonacoModel(`file://${SOURCE_FILE}`, 'cpp', 'void render() {}')
    const context: LspModelContext = {
      route: LOCAL_LSP_HOST_ROUTE,
      worktree: WORKSPACE_ROOT,
      filePath: SOURCE_FILE,
      languageId: 'cpp',
      documentUri: `file://${SOURCE_FILE}`
    }
    const openFile = vi.fn((file: { filePath: string }) => file.filePath)
    const state = stubAs<AppState>({
      activeWorktreeId: 'wt-cpp',
      repos: [{ id: 'repo-cpp', path: WORKSPACE_ROOT, displayName: 'engine' }],
      worktreesByRepo: {
        'repo-cpp': [
          {
            id: 'wt-cpp',
            repoId: 'repo-cpp',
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
          relativePath: 'src/renderer.cpp',
          worktreeId: 'wt-cpp',
          language: 'cpp',
          isDirty: false,
          mode: 'edit'
        }
      ],
      openFile,
      setPendingEditorReveal: vi.fn()
    })

    const request = vi.fn(async () => ({
      responses: [
        {
          serverId: 'clangd',
          sessionKey: 'local|engine|clangd',
          result: `file://${HEADER_FILE}`
        }
      ]
    }))

    const fake = createFakeLspClient()
    fake.setSessions([
      {
        ...makeTestLspSession('clangd', ['cpp']),
        sessionKey: 'local|engine|clangd',
        projectRoot: WORKSPACE_ROOT
      }
    ])
    fake.confirmDocument(SOURCE_FILE, 'cpp')
    const client = { ...fake.client, request }
    const registeredActions: Monaco.editor.IActionDescriptor[] = []
    const fakeEditor = stubAs<Monaco.editor.IStandaloneCodeEditor>({
      getModel: () => model,
      addAction: vi.fn((descriptor: Monaco.editor.IActionDescriptor) => {
        registeredActions.push(descriptor)
        return { dispose: vi.fn() }
      })
    })

    const monacoApi = {
      KeyMod: { Alt: 512 },
      KeyCode: { KeyO: 45 },
      Uri: { parse: (raw: string) => makeFakeMonacoUri(raw) }
    }

    const disposable = installClangdSwitchSourceHeaderAction(
      fakeEditor,
      stubAs<Pick<typeof Monaco, 'KeyMod' | 'KeyCode' | 'Uri'>>(monacoApi),
      {
        client,
        getState: () => state,
        resolveModelContext: () => context,
        getAllowanceCache: () => new LspExternalDefinitionAllowanceCache()
      }
    )

    expect(registeredActions[0]?.id).toBe(CLANGD_SWITCH_SOURCE_HEADER_ACTION_ID)
    expect(registeredActions[0]?.keybindings).toEqual([512 | 45])

    const outcome = await switchClangdSourceHeader(fakeEditor, {
      monaco: stubAs<Pick<typeof Monaco, 'Uri'>>(monacoApi),
      client,
      getState: () => state,
      resolveModelContext: () => context,
      getAllowanceCache: () => new LspExternalDefinitionAllowanceCache()
    })

    expect(outcome).toEqual({ switched: true, targetUri: `file://${HEADER_FILE}` })
    expect(request).toHaveBeenCalledWith(
      LOCAL_LSP_HOST_ROUTE,
      expect.objectContaining({
        serverId: 'clangd',
        method: 'textDocument/switchSourceHeader',
        lspParams: { uri: `file://${SOURCE_FILE}` }
      }),
      expect.objectContaining({ timeoutMs: expect.any(Number) })
    )
    expect(openFile).toHaveBeenCalledWith(
      expect.objectContaining({
        filePath: HEADER_FILE,
        relativePath: 'include/renderer.hpp',
        worktreeId: 'wt-cpp',
        language: 'cpp',
        mode: 'edit'
      }),
      expect.objectContaining({ focusEditor: true })
    )
    disposable.dispose()
  })
})
