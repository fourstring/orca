// @vitest-environment happy-dom
import type * as Monaco from 'monaco-editor'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import { LOCAL_LSP_HOST_ROUTE } from '@/runtime/lsp/lsp-runtime-client'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { AppState } from '@/store/types'
import {
  getLspExternalDefinitionAllowanceCache,
  resetLspExternalDefinitionAllowanceCacheForTesting
} from '../lsp/monaco-bridge/lsp-model-context-store'
import {
  createFakeMonacoModel,
  makeFakeMonacoUri
} from '../lsp/monaco-bridge/monaco-lsp-bridge-test-harness'
import { createOrcaCodeEditorOpener } from '../lsp/workbench/orca-code-editor-opener'
import { registerNavigationModelContext } from './monaco-navigation-context'
import {
  clearPendingNavigationRestore,
  navigateEditorHistory
} from './monaco-navigation-history-controller'
import { editorNavigationHistory } from './navigation-history'

const WORKSPACE_ROOT = '/repo'
const SOURCE_PATH = '/repo/src/index.ts'
const OTHER_WORKSPACE_PATH = '/repo/src/helper.ts'
const EXTERNAL_PATH = '/usr/lib/node_modules/@types/pkg/index.d.ts'
const FIXED_NOW_MS = 1_700_000_000_000

const mockStore: { state: AppState | null } = vi.hoisted(() => ({
  state: null
}))

vi.mock('@/store/index', () => ({
  useAppStore: {
    getState: () => mockStore.state!
  }
}))

function stubAs<T>(value: unknown): T {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test doubles implement only the store/Monaco fields read by navigation history.
  return value as T
}

function makeEditor(
  model: Monaco.editor.ITextModel,
  lineNumber: number,
  column: number
): Monaco.editor.ICodeEditor {
  return stubAs<Monaco.editor.ICodeEditor>({
    getModel: () => model,
    getPosition: () => ({ lineNumber, column }),
    setPosition: vi.fn(),
    revealPositionInCenterIfOutsideViewport: vi.fn(),
    focus: vi.fn()
  })
}

describe('External read-only LSP definition navigation history (#22)', () => {
  let openFiles: OpenFile[]
  let openFileSpy: ReturnType<typeof vi.fn>
  let unregisterNavContext: (() => void) | null = null

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(FIXED_NOW_MS)
    editorNavigationHistory.clear()
    clearPendingNavigationRestore()
    resetLspExternalDefinitionAllowanceCacheForTesting()
    openFiles = [
      {
        id: SOURCE_PATH,
        filePath: SOURCE_PATH,
        relativePath: 'src/index.ts',
        worktreeId: 'wt-1',
        language: 'typescript',
        isDirty: false,
        mode: 'edit'
      }
    ]
    openFileSpy = vi.fn((file: Partial<OpenFile> & { filePath: string }) => {
      const id = file.filePath
      if (!openFiles.some((entry) => entry.id === id)) {
        openFiles.push({
          id,
          filePath: file.filePath,
          relativePath: file.relativePath ?? file.filePath,
          worktreeId: file.worktreeId ?? 'wt-1',
          runtimeEnvironmentId: file.runtimeEnvironmentId ?? null,
          language: file.language ?? 'typescript',
          isDirty: false,
          mode: 'edit',
          readOnly: file.readOnly,
          lspExternalDefinitionToken: file.lspExternalDefinitionToken
        })
      }
      return id
    })
    mockStore.state = stubAs<AppState>({
      activeWorktreeId: 'wt-1',
      repos: [{ id: 'repo-1', path: WORKSPACE_ROOT, displayName: 'repo' }],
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
      get openFiles() {
        return openFiles
      },
      openFile: openFileSpy,
      setPendingEditorReveal: vi.fn(),
      setMarkdownViewMode: vi.fn(),
      setActiveFile: vi.fn()
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    unregisterNavContext?.()
    unregisterNavContext = null
    editorNavigationHistory.clear()
    clearPendingNavigationRestore()
    resetLspExternalDefinitionAllowanceCacheForTesting()
  })

  it('retains read-only external identity across Back -> close -> Forward, and refuses to reopen as writable once allowance expires', () => {
    const sourceModel = createFakeMonacoModel(`file://${SOURCE_PATH}`, 'typescript', 'foo()')
    const externalModel = createFakeMonacoModel(
      `file://${EXTERNAL_PATH}`,
      'typescript',
      'export declare function foo(): void'
    )
    unregisterNavContext = registerNavigationModelContext(sourceModel.uri.toString(), {
      worktreeId: 'wt-1',
      filePath: SOURCE_PATH,
      relativePath: 'src/index.ts',
      mode: 'edit'
    })
    const sourceEditor = makeEditor(sourceModel, 4, 3)
    const externalEditor = makeEditor(externalModel, 12, 1)

    const cache = getLspExternalDefinitionAllowanceCache()
    cache.recordAllowances([
      {
        serverId: 'vtsls',
        executionHostId: LOCAL_EXECUTION_HOST_ID,
        filePath: EXTERNAL_PATH,
        token: 'ext-tok-live',
        expiresAt: FIXED_NOW_MS + 60_000
      }
    ])

    const opener = createOrcaCodeEditorOpener({
      getState: () => mockStore.state!,
      resolveModelContext: () => ({
        route: LOCAL_LSP_HOST_ROUTE,
        worktree: WORKSPACE_ROOT,
        worktreeId: 'wt-1',
        fileId: SOURCE_PATH,
        filePath: SOURCE_PATH,
        languageId: 'typescript',
        documentUri: `file://${SOURCE_PATH}`
      }),
      getAllowanceCache: () => cache
    })

    // 1. F12 jump from workspace file into external read-only definition.
    expect(
      opener.openCodeEditor(sourceEditor, makeFakeMonacoUri(`file://${EXTERNAL_PATH}`), {
        lineNumber: 12,
        column: 1
      })
    ).toBe(true)
    expect(openFileSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        filePath: EXTERNAL_PATH,
        readOnly: true,
        lspExternalDefinitionToken: 'ext-tok-live'
      }),
      expect.anything()
    )

    // 2. Navigate Back to source file, then close the external tab.
    clearPendingNavigationRestore()
    expect(
      navigateEditorHistory('back', externalEditor, {
        worktreeId: 'wt-1',
        filePath: EXTERNAL_PATH,
        relativePath: 'index.d.ts',
        mode: 'edit',
        externalSource: 'lsp-definition'
      })
    ).toBe(true)
    openFiles = openFiles.filter((file) => file.filePath !== EXTERNAL_PATH)
    openFileSpy.mockClear()

    // 3. Forward while allowance is still valid must reopen with readOnly + token.
    clearPendingNavigationRestore()
    expect(
      navigateEditorHistory('forward', sourceEditor, {
        worktreeId: 'wt-1',
        filePath: SOURCE_PATH,
        relativePath: 'src/index.ts',
        mode: 'edit'
      })
    ).toBe(true)
    expect(openFileSpy).toHaveBeenCalledTimes(1)
    expect(openFileSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        filePath: EXTERNAL_PATH,
        readOnly: true,
        lspExternalDefinitionToken: 'ext-tok-live'
      }),
      expect.anything()
    )

    // 4. Back again, close external tab, and expire/clear allowance cache -> Forward MUST NOT open as writable!
    clearPendingNavigationRestore()
    expect(
      navigateEditorHistory('back', externalEditor, {
        worktreeId: 'wt-1',
        filePath: EXTERNAL_PATH,
        relativePath: 'index.d.ts',
        mode: 'edit',
        externalSource: 'lsp-definition'
      })
    ).toBe(true)
    openFiles = openFiles.filter((file) => file.filePath !== EXTERNAL_PATH)
    cache.clear()
    openFileSpy.mockClear()

    clearPendingNavigationRestore()
    expect(
      navigateEditorHistory('forward', sourceEditor, {
        worktreeId: 'wt-1',
        filePath: SOURCE_PATH,
        relativePath: 'src/index.ts',
        mode: 'edit'
      })
    ).toBe(false)
    expect(openFileSpy).not.toHaveBeenCalled()
  })

  it('recovers an already-open read-only external tab token even after cache expiry and skips expired entries to later valid workspace targets', () => {
    const sourceModel = createFakeMonacoModel(`file://${SOURCE_PATH}`, 'typescript', 'foo()')
    const sourceEditor = makeEditor(sourceModel, 2, 1)

    editorNavigationHistory.record({
      worktreeId: 'wt-1',
      filePath: SOURCE_PATH,
      relativePath: 'src/index.ts',
      runtimeEnvironmentId: null,
      line: 2,
      column: 1,
      mode: 'edit'
    })
    editorNavigationHistory.record(
      {
        worktreeId: 'wt-1',
        filePath: EXTERNAL_PATH,
        relativePath: 'index.d.ts',
        runtimeEnvironmentId: null,
        line: 8,
        column: 1,
        mode: 'edit',
        externalSource: 'lsp-definition'
      },
      { forceNewEntry: true }
    )
    editorNavigationHistory.record(
      {
        worktreeId: 'wt-1',
        filePath: OTHER_WORKSPACE_PATH,
        relativePath: 'src/helper.ts',
        runtimeEnvironmentId: null,
        line: 5,
        column: 1,
        mode: 'edit'
      },
      { forceNewEntry: true }
    )
    // Rewind to SOURCE_PATH (with cache empty and external tab closed).
    editorNavigationHistory.back('wt-1')
    editorNavigationHistory.back('wt-1')

    // 1. With external tab closed and cache expired, Forward skips stale external entry and lands on OTHER_WORKSPACE_PATH.
    expect(
      navigateEditorHistory('forward', sourceEditor, {
        worktreeId: 'wt-1',
        filePath: SOURCE_PATH,
        relativePath: 'src/index.ts',
        mode: 'edit'
      })
    ).toBe(true)
    expect(openFileSpy).toHaveBeenCalledTimes(1)
    expect(openFileSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({ filePath: OTHER_WORKSPACE_PATH }),
      expect.anything()
    )

    // 2. If the external tab IS open as read-only with its token, Back recovers it even with empty cache.
    editorNavigationHistory.clear()
    editorNavigationHistory.record({
      worktreeId: 'wt-1',
      filePath: SOURCE_PATH,
      relativePath: 'src/index.ts',
      runtimeEnvironmentId: null,
      line: 2,
      column: 1,
      mode: 'edit'
    })
    editorNavigationHistory.record(
      {
        worktreeId: 'wt-1',
        filePath: EXTERNAL_PATH,
        relativePath: 'index.d.ts',
        runtimeEnvironmentId: null,
        line: 8,
        column: 1,
        mode: 'edit',
        externalSource: 'lsp-definition'
      },
      { forceNewEntry: true }
    )
    editorNavigationHistory.record(
      {
        worktreeId: 'wt-1',
        filePath: OTHER_WORKSPACE_PATH,
        relativePath: 'src/helper.ts',
        runtimeEnvironmentId: null,
        line: 5,
        column: 1,
        mode: 'edit'
      },
      { forceNewEntry: true }
    )
    openFiles.push({
      id: EXTERNAL_PATH,
      filePath: EXTERNAL_PATH,
      relativePath: 'index.d.ts',
      worktreeId: 'wt-1',
      runtimeEnvironmentId: null,
      language: 'typescript',
      isDirty: false,
      mode: 'edit',
      readOnly: true,
      lspExternalDefinitionToken: 'open-tab-tok'
    })
    openFileSpy.mockClear()
    clearPendingNavigationRestore()
    const helperEditor = makeEditor(
      createFakeMonacoModel(`file://${OTHER_WORKSPACE_PATH}`, 'typescript', 'export {}'),
      5,
      1
    )
    expect(
      navigateEditorHistory('back', helperEditor, {
        worktreeId: 'wt-1',
        filePath: OTHER_WORKSPACE_PATH,
        relativePath: 'src/helper.ts',
        mode: 'edit'
      })
    ).toBe(true)
    expect(openFileSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        filePath: EXTERNAL_PATH,
        readOnly: true,
        lspExternalDefinitionToken: 'open-tab-tok'
      }),
      expect.anything()
    )
  })
})
