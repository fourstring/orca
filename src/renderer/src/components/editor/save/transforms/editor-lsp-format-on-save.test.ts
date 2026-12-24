import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { RuntimeFileOperationArgs } from '@/runtime/files/runtime-file-client-types'
import { LOCAL_LSP_HOST_ROUTE } from '@/runtime/lsp/lsp-runtime-client'
import type * as LspClientModule from '@/runtime/lsp/lsp-runtime-client'
import { createFakeLspClient } from '@/lib/editor/lsp/monaco-bridge/monaco-lsp-bridge-test-harness'
import type { LspSessionStatusSnapshot } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { applyLspTextEdits } from '../../../../../../shared/lsp/text-edits/apply-lsp-text-edits'
import {
  createEditorStore,
  stubEditorWindow
} from '../../autosave/editor-autosave-controller-test-fixture'
import { editorFormatOnSave } from './editor-format-on-save'

const mockCallRuntimeRpc = vi.fn()
const mockLspRequest = vi.fn<LspClientModule.LspRuntimeClient['request']>()
let fake: ReturnType<typeof createFakeLspClient>
const mockToastError = vi.fn()

vi.mock('sonner', () => ({
  toast: {
    error: (...args: unknown[]) => mockToastError(...args)
  }
}))

vi.mock('@/runtime/rpc/calls/runtime-rpc-call', () => ({
  callRuntimeRpc: (...args: unknown[]) => mockCallRuntimeRpc(...args)
}))

vi.mock('@/runtime/lsp/lsp-runtime-client', async (importOriginal) => ({
  ...(await importOriginal<typeof LspClientModule>()),
  getLspRuntimeClient: () => fake.client
}))

function createFile(patch: Partial<OpenFile> = {}): OpenFile {
  return {
    id: 'tab-1',
    filePath: '/repo/main.go',
    relativePath: 'main.go',
    worktreeId: 'wt-1',
    language: 'go',
    isDirty: true,
    mode: 'edit',
    ...patch
  }
}

function createContext(patch: Partial<RuntimeFileOperationArgs> = {}): RuntimeFileOperationArgs {
  return {
    target: { kind: 'local' },
    worktreeId: 'wt-1',
    worktreePath: '/repo',
    expectedExecutionHostId: 'local',
    ...patch
  }
}

function activeFormattingSession(
  overrides: Partial<LspSessionStatusSnapshot> = {}
): LspSessionStatusSnapshot {
  return {
    sessionKey: 'local:/repo:gopls',
    serverId: 'gopls',
    displayName: 'gopls',
    languageIds: ['go'],
    state: 'ready',
    projectRoot: '/repo',
    executionHostId: 'local',
    trustedWorkspace: true,
    capabilities: { documentFormattingProvider: true },
    ...overrides
  }
}

function confirmFormattingInput(file: OpenFile, text: string): void {
  fake.client.trackOpenDocument(LOCAL_LSP_HOST_ROUTE, {
    filePath: file.filePath,
    documentUri: `file://${file.filePath}`,
    languageId: file.language ?? 'go',
    ...(file.worktreeId === 'folder:fld-1'
      ? { folderPath: '/folders/notes' }
      : { worktree: 'id:wt-1' }),
    version: 1,
    text
  })
}

describe('editorFormatOnSave priority and LSP formatting fallback', () => {
  let store: ReturnType<typeof createEditorStore>

  beforeEach(() => {
    stubEditorWindow()
    store = createEditorStore()
    store.setState({
      settings: {
        ...store.getState().settings!,
        editorFormatOnSave: true
      }
    })
    mockCallRuntimeRpc.mockReset()
    mockLspRequest.mockReset()
    fake = createFakeLspClient()
    fake.client.request = mockLspRequest
    mockToastError.mockReset()
  })

  afterEach(() => {
    fake.client.dispose()
    vi.unstubAllGlobals()
  })

  it('prefers the repo CLI formatter when it returns formatted text without calling LSP', async () => {
    const file = createFile()
    store.setState({ openFiles: [file] })
    store.getState().setEditorDraft(file.id, 'package main\nfunc main(){}\n')
    mockCallRuntimeRpc.mockResolvedValue({
      kind: 'formatted',
      text: 'package main\n\nfunc main() {}\n'
    })
    fake.setSessions([activeFormattingSession()])
    confirmFormattingInput(file, 'package main\nfunc main(){}\n')

    const result = await editorFormatOnSave(
      store,
      file,
      createContext(),
      'user',
      'package main\nfunc main(){}\n',
      () => {}
    )

    expect(result).toBe('package main\n\nfunc main() {}\n')
    expect(mockCallRuntimeRpc).toHaveBeenCalledTimes(1)
    expect(mockLspRequest).not.toHaveBeenCalled()
    expect(store.getState().editorDrafts[file.id]).toBe('package main\n\nfunc main() {}\n')
  })

  it('falls back to LSP textDocument/formatting when repo formatter returns skipped', async () => {
    const file = createFile()
    const before = 'package main\nfunc main(){}\n'
    store.setState({ openFiles: [file] })
    store.getState().setEditorDraft(file.id, before)
    mockCallRuntimeRpc.mockResolvedValue({ kind: 'skipped' })
    fake.setSessions([activeFormattingSession()])
    confirmFormattingInput(file, before)
    mockLspRequest.mockResolvedValue({
      responses: [
        {
          serverId: 'gopls',
          sessionKey: 'local:/repo:gopls',
          result: [
            {
              range: { start: { line: 1, character: 11 }, end: { line: 1, character: 13 } },
              newText: ' {}'
            },
            {
              range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } },
              newText: '\n'
            }
          ]
        }
      ]
    })

    const result = await editorFormatOnSave(store, file, createContext(), 'user', before, () => {})

    expect(result).toBe('package main\n\nfunc main() {}\n')
    expect(mockLspRequest).toHaveBeenCalledWith(
      { target: { kind: 'local' }, at: 'local' },
      expect.objectContaining({
        worktree: 'id:wt-1',
        filePath: '/repo/main.go',
        languageId: 'go',
        method: 'textDocument/formatting',
        lspParams: {
          textDocument: { uri: 'file:///repo/main.go' },
          options: { tabSize: 2, insertSpaces: true }
        }
      }),
      expect.objectContaining({ timeoutMs: expect.any(Number) })
    )
    expect(store.getState().editorDrafts[file.id]).toBe('package main\n\nfunc main() {}\n')
    expect(mockToastError).not.toHaveBeenCalled()
  })

  it('uses LSP textDocument/formatting directly for Folder Workspaces without calling files.formatText', async () => {
    const file = createFile({
      worktreeId: 'folder:fld-1',
      filePath: '/folders/notes/main.zig',
      relativePath: 'main.zig',
      language: 'zig'
    })
    const before = 'const  x = 1;\n'
    store.setState({ openFiles: [file] })
    store.getState().setEditorDraft(file.id, before)
    fake.setSessions([
      activeFormattingSession({
        sessionKey: 'local:/folders/notes:zls',
        serverId: 'zls',
        languageIds: ['zig'],
        projectRoot: '/folders/notes'
      })
    ])
    confirmFormattingInput(file, before)
    mockLspRequest.mockResolvedValue({
      responses: [
        {
          serverId: 'zls',
          sessionKey: 'local:/folders/notes:zls',
          result: [
            {
              range: { start: { line: 0, character: 5 }, end: { line: 0, character: 7 } },
              newText: ' '
            }
          ]
        }
      ]
    })

    const result = await editorFormatOnSave(
      store,
      file,
      createContext({ worktreeId: 'folder:fld-1', worktreePath: '/folders/notes' }),
      'user',
      before,
      () => {}
    )

    expect(result).toBe('const x = 1;\n')
    expect(mockCallRuntimeRpc).not.toHaveBeenCalled()
    expect(mockLspRequest).toHaveBeenCalledWith(
      { target: { kind: 'local' }, at: 'local' },
      expect.objectContaining({
        folderPath: '/folders/notes',
        filePath: '/folders/notes/main.zig',
        languageId: 'zig',
        method: 'textDocument/formatting'
      }),
      expect.any(Object)
    )
    expect(mockToastError).not.toHaveBeenCalled()
  })

  it('returns original text silently when no active LSP formatting provider is present', async () => {
    const file = createFile()
    const before = 'package main\nfunc main(){}\n'
    store.setState({ openFiles: [file] })
    mockCallRuntimeRpc.mockResolvedValue({ kind: 'skipped' })
    fake.setSessions([activeFormattingSession({ capabilities: { hoverProvider: true } })])
    confirmFormattingInput(file, before)

    const result = await editorFormatOnSave(store, file, createContext(), 'user', before, () => {})

    expect(result).toBe(before)
    expect(mockLspRequest).not.toHaveBeenCalled()
    expect(mockToastError).not.toHaveBeenCalled()
  })

  it('honors assertCurrent before and after the LSP formatting request', async () => {
    const file = createFile()
    store.setState({ openFiles: [file] })
    mockCallRuntimeRpc.mockResolvedValue({ kind: 'skipped' })
    fake.setSessions([activeFormattingSession()])
    confirmFormattingInput(file, 'package main\n')

    let stale = false
    const assertCurrent = () => {
      if (stale) {
        throw new Error('save_discarded')
      }
    }
    mockLspRequest.mockImplementation(async () => {
      stale = true
      return {
        responses: [
          {
            serverId: 'gopls',
            sessionKey: 'local:/repo:gopls',
            result: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 7 } },
                newText: 'PACKAGE'
              }
            ]
          }
        ]
      }
    })

    await expect(
      editorFormatOnSave(store, file, createContext(), 'user', 'package main\n', assertCurrent)
    ).rejects.toThrow('save_discarded')
    expect(mockToastError).not.toHaveBeenCalled()
  })

  it('discards formatting when a replacement lease owns the same URI, version and text', async () => {
    const file = createFile()
    const before = 'package main\n'
    store.setState({ openFiles: [file] })
    store.getState().setEditorDraft(file.id, before)
    mockCallRuntimeRpc.mockResolvedValue({ kind: 'skipped' })
    fake.setSessions([activeFormattingSession()])
    confirmFormattingInput(file, before)
    mockLspRequest.mockImplementation(async () => {
      confirmFormattingInput(file, before)
      return {
        responses: [
          {
            serverId: 'gopls',
            sessionKey: 'local:/repo:gopls',
            result: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 7 } },
                newText: 'PACKAGE'
              }
            ]
          }
        ]
      }
    })
    const result = await editorFormatOnSave(store, file, createContext(), 'user', before, () => {})
    expect(result).toBe(before)
    expect(store.getState().editorDrafts[file.id]).toBe(before)
    expect(
      fake.client.getOpenDocumentGeneration(LOCAL_LSP_HOST_ROUTE, 'file:///repo/main.go')
    ).toBe(2)
  })

  it('applies multiple UTF-16 LSP text edits deterministically across surrogate pairs and CRLF', () => {
    const input = 'const s = "🚀";\r\nconst  b = 1;\r\n'
    const output = applyLspTextEdits(input, [
      {
        range: { start: { line: 0, character: 14 }, end: { line: 0, character: 15 } },
        newText: ''
      },
      { range: { start: { line: 1, character: 5 }, end: { line: 1, character: 7 } }, newText: ' ' }
    ])
    expect(output).toBe('const s = "🚀"\r\nconst b = 1;\r\n')
  })
})
