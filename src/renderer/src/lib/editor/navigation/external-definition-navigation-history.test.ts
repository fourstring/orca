// @vitest-environment happy-dom
import type * as Monaco from 'monaco-editor'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import { LOCAL_LSP_HOST_ROUTE } from '@/runtime/lsp/lsp-runtime-client'
import { replaceRuntimeEnvironmentRevisions } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import type { HostRoute } from '@/runtime/rpc/targets/runtime-client-target'
import { getEditorModelOwnerKey } from '@/components/editor/model-lifetime/identity/editor-model-owner'
import { editorBufferIdentityOf } from '@/store/slices/editor/buffers/editor-buffer-identity'
import {
  applyOpenFileToState,
  type OpenFileApplyScratch
} from '@/store/slices/editor/opening/open-file-apply'
import { refreshExistingOpenFile } from '@/store/slices/editor/opening/open-file-existing-tab-refresh'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { AppState } from '@/store/types'
import { dispatchLspDocumentRequest } from '../lsp/monaco-bridge/lsp-adapter-request-dispatch'
import {
  getLspExternalDefinitionAllowanceCache,
  resetLspExternalDefinitionAllowanceCacheForTesting
} from '../lsp/monaco-bridge/lsp-model-context-store'
import {
  createFakeCancellationToken,
  createFakeLspClient,
  createFakeMonacoHarness,
  createFakeMonacoModel,
  makeFakeMonacoUri,
  makeTestLspSession
} from '../lsp/monaco-bridge/monaco-lsp-bridge-test-harness'
import { lookupExternalDefinitionAllowance } from '../lsp/workbench/lsp-target-file-locator'
import { createOrcaCodeEditorOpener } from '../lsp/workbench/orca-code-editor-opener'
import { registerNavigationModelContext } from './monaco-navigation-context'
import {
  clearPendingNavigationRestore,
  navigateEditorHistory
} from './monaco-navigation-history-controller'
import { editorNavigationHistory } from './navigation-history'
import { restoreCrossFileNavigationTarget } from './navigation-history-restore-target'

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
    replaceRuntimeEnvironmentRevisions([])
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

  it('keeps an already-open ordinary writable tab untouched across Back -> Close external def -> reopen writable -> Forward (#22)', () => {
    const sourceModel = createFakeMonacoModel(`file://${SOURCE_PATH}`, 'typescript', 'foo()')
    const externalModel = createFakeMonacoModel(
      `file://${EXTERNAL_PATH}`,
      'typescript',
      'export declare function foo(): void'
    )
    unregisterNavContext = registerNavigationModelContext(sourceModel.uri.toString(), {
      fileId: SOURCE_PATH,
      worktreeId: 'wt-1',
      filePath: SOURCE_PATH,
      relativePath: 'src/index.ts',
      mode: 'edit'
    })
    const sourceEditor = makeEditor(sourceModel, 4, 3)
    const externalEditor = makeEditor(externalModel, 12, 1)

    const cache = getLspExternalDefinitionAllowanceCache()
    cache.recordAllowances(
      [
        {
          serverId: 'vtsls',
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          filePath: EXTERNAL_PATH,
          token: 'ext-tok-live',
          expiresAt: FIXED_NOW_MS + 60_000
        }
      ],
      LOCAL_LSP_HOST_ROUTE
    )

    // Wire real applyOpenFileToState so existing-tab matching and identity isolation run unmodified.
    const realOpenFile = vi.fn((file: Omit<OpenFile, 'id' | 'isDirty'>, options?: unknown) => {
      const scratch: OpenFileApplyScratch = {
        editorItemFileId: file.filePath,
        editorItemTargetGroupId: undefined,
        editorItemIsPreview: false,
        refused: false
      }
      const stateSnapshot = stubAs<AppState>({
        ...mockStore.state!,
        openFiles,
        settings: { previewTabsEnabled: false },
        tabsByWorktree: {},
        unifiedTabsByWorktree: {},
        browserTabsByWorktree: {},
        groupsByWorktree: {},
        activeGroupIdByWorktree: {},
        activeFileIdByWorktree: {},
        tabBarOrderByWorktree: {},
        recentlyClosedEditorTabsByWorktree: {},
        recentlyClosedTabKindsByWorktree: {},
        editorDrafts: {},
        editorCursorLine: {},
        markdownViewMode: {},
        markdownRichModeSizeOverride: {},
        editorViewMode: {},
        markdownFrontmatterVisible: {},
        markdownTableOfContentsVisible: {}
      })
      const patch = applyOpenFileToState(stateSnapshot, file, stubAs(options), scratch)
      if (patch.openFiles) {
        openFiles = patch.openFiles
      }
      return scratch.editorItemFileId
    })
    mockStore.state = stubAs<AppState>({
      ...mockStore.state!,
      get openFiles() {
        return openFiles
      },
      openFile: realOpenFile
    })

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

    // 1. F12 to external read-only definition -> Back -> Close external tab.
    expect(
      opener.openCodeEditor(sourceEditor, makeFakeMonacoUri(`file://${EXTERNAL_PATH}`), {
        lineNumber: 12,
        column: 1
      })
    ).toBe(true)
    const openedExternal = openFiles.find((entry) => entry.filePath === EXTERNAL_PATH)!
    expect(openedExternal.readOnly).toBe(true)
    expect(openedExternal.lspExternalDefinitionToken).toBe('ext-tok-live')

    clearPendingNavigationRestore()
    expect(
      navigateEditorHistory('back', externalEditor, {
        fileId: openedExternal.id,
        worktreeId: 'wt-1',
        filePath: EXTERNAL_PATH,
        relativePath: EXTERNAL_PATH,
        mode: 'edit',
        externalSource: 'lsp-definition'
      })
    ).toBe(true)
    openFiles = openFiles.filter((entry) => entry.id !== openedExternal.id)

    // 2. Reopen the SAME absolute path normally as an ordinary writable tab under the same owner.
    const writableId = realOpenFile(
      {
        filePath: EXTERNAL_PATH,
        relativePath: EXTERNAL_PATH,
        worktreeId: 'wt-1',
        runtimeEnvironmentId: null,
        language: 'typescript',
        mode: 'edit'
      },
      { focusEditor: true, suppressActiveRuntimeFallback: true }
    )
    const writableTabBefore = openFiles.find((entry) => entry.id === writableId)!
    expect(writableTabBefore.readOnly).toBeUndefined()
    expect(writableTabBefore.lspExternalDefinitionToken).toBeUndefined()

    // 3. Forward MUST NOT attach lspExternalDefinitionToken onto the writable tab or downgrade it.
    clearPendingNavigationRestore()
    vi.mocked(mockStore.state!.setPendingEditorReveal).mockClear()
    expect(
      navigateEditorHistory('forward', sourceEditor, {
        fileId: SOURCE_PATH,
        worktreeId: 'wt-1',
        filePath: SOURCE_PATH,
        relativePath: 'src/index.ts',
        mode: 'edit'
      })
    ).toBe(true)

    const writableTabAfter = openFiles.find((entry) => entry.id === writableId)!
    const restoredExternal = openFiles.find(
      (entry) => entry.id !== writableId && entry.filePath === EXTERNAL_PATH
    )!
    expect(writableTabAfter.readOnly).toBeUndefined()
    expect(writableTabAfter.lspExternalDefinitionToken).toBeUndefined()
    expect(restoredExternal).toMatchObject({
      filePath: EXTERNAL_PATH,
      readOnly: true,
      lspExternalDefinitionToken: 'ext-tok-live'
    })
    expect(editorBufferIdentityOf(restoredExternal, mockStore.state!)).toBeNull()
    expect(getEditorModelOwnerKey(restoredExternal, mockStore.state!)).not.toBe(
      getEditorModelOwnerKey(writableTabAfter, mockStore.state!)
    )
    expect(mockStore.state!.setPendingEditorReveal).toHaveBeenLastCalledWith(
      expect.objectContaining({ fileId: restoredExternal.id, line: 12, column: 1 })
    )

    // Defense-in-depth: refreshExistingOpenFile never attaches external token onto a writable tab.
    const refreshedWritable = refreshExistingOpenFile({
      existing: writableTabAfter,
      file: {
        filePath: EXTERNAL_PATH,
        relativePath: EXTERNAL_PATH,
        worktreeId: 'wt-1',
        runtimeEnvironmentId: null,
        language: 'typescript',
        mode: 'edit',
        readOnly: true,
        lspExternalDefinitionToken: 'ext-tok-live'
      },
      options: undefined,
      isPreview: false,
      runtimeEnvironmentId: null,
      operationProvenance: undefined
    })
    expect(refreshedWritable?.readOnly).toBeUndefined()
    expect(refreshedWritable?.lspExternalDefinitionToken).toBeUndefined()

    // Defense-in-depth: restoreCrossFileNavigationTarget refuses to reveal if openFile returns a writable tab.
    const badReveal = vi.fn()
    const badState = stubAs<AppState>({
      ...mockStore.state!,
      openFiles: [writableTabAfter],
      openFile: vi.fn(() => writableTabAfter.id),
      setPendingEditorReveal: badReveal
    })
    restoreCrossFileNavigationTarget(badState, {
      worktreeId: 'wt-1',
      filePath: EXTERNAL_PATH,
      relativePath: EXTERNAL_PATH,
      runtimeEnvironmentId: null,
      line: 12,
      column: 1,
      mode: 'edit',
      externalSource: 'lsp-definition'
    })
    expect(badReveal).not.toHaveBeenCalled()
  })

  it('namespaces same-path external allowances by client host route and pairing generation across runtimes (N04)', async () => {
    const SDK_PATH = '/usr/include/sdk/types.h'
    const routeA: HostRoute = {
      target: { kind: 'environment', environmentId: 'env-a' },
      at: LOCAL_EXECUTION_HOST_ID
    }
    const routeB: HostRoute = {
      target: { kind: 'environment', environmentId: 'env-b' },
      at: LOCAL_EXECUTION_HOST_ID
    }
    replaceRuntimeEnvironmentRevisions([
      { id: 'env-a', createdAt: 1, pairingRevision: 10 },
      { id: 'env-b', createdAt: 1, pairingRevision: 10 }
    ])

    const cache = getLspExternalDefinitionAllowanceCache()
    const harness = createFakeMonacoHarness()
    let activeToken = 'tok-runtime-a'
    const fakeClient = createFakeLspClient(async () => ({
      responses: [
        {
          serverId: 'clangd',
          sessionKey: 'local|/repo|clangd',
          result: [
            {
              uri: `file://${SDK_PATH}`,
              range: { start: { line: 4, character: 0 }, end: { line: 4, character: 6 } }
            }
          ],
          // Both remote runtimes mint server-relative executionHostId: 'local' for the same SDK path.
          externalDefinitions: [
            {
              token: activeToken,
              executionHostId: LOCAL_EXECUTION_HOST_ID,
              filePath: SDK_PATH,
              serverId: 'clangd',
              expiresAt: FIXED_NOW_MS + 60_000
            }
          ]
        }
      ]
    }))
    fakeClient.setSessions([makeTestLspSession('clangd', ['c'], { definitionProvider: true })])
    fakeClient.client.trackOpenDocument(routeA, {
      filePath: '/repo/main.c',
      languageId: 'c',
      documentUri: 'file:///repo/main.c',
      version: 1
    })
    fakeClient.client.trackOpenDocument(routeB, {
      filePath: '/repo/main.c',
      languageId: 'c',
      documentUri: 'file:///repo/main.c',
      version: 1
    })
    const deps = {
      monaco: harness.monaco,
      client: fakeClient.client,
      allowanceCache: cache,
      resolveModelContext: () => null,
      resolveOpenModelUri: () => makeFakeMonacoUri(`file://${SDK_PATH}`),
      getWorkspaceEditApplier: () => null
    }

    try {
      // 1. Resolve same SDK path on runtime A, then runtime B -> neither overwrites the other.
      expect(
        await dispatchLspDocumentRequest(
          deps,
          {
            route: routeA,
            worktree: '/repo',
            filePath: '/repo/main.c',
            languageId: 'c',
            documentUri: 'file:///repo/main.c'
          },
          'textDocument/definition',
          {},
          createFakeCancellationToken().token
        )
      ).toHaveLength(1)
      activeToken = 'tok-runtime-b'
      expect(
        await dispatchLspDocumentRequest(
          deps,
          {
            route: routeB,
            worktree: '/repo',
            filePath: '/repo/main.c',
            languageId: 'c',
            documentUri: 'file:///repo/main.c'
          },
          'textDocument/definition',
          {},
          createFakeCancellationToken().token
        )
      ).toHaveLength(1)

      expect(lookupExternalDefinitionAllowance(cache, routeA, SDK_PATH)?.token).toBe(
        'tok-runtime-a'
      )
      expect(lookupExternalDefinitionAllowance(cache, routeB, SDK_PATH)?.token).toBe(
        'tok-runtime-b'
      )
      expect(lookupExternalDefinitionAllowance(cache, LOCAL_LSP_HOST_ROUTE, SDK_PATH)).toBeNull()

      // 2. Back/Close/Forward on runtime A replays A's token (never B's).
      const revealSpy = vi.fn()
      const openedArgs: Partial<OpenFile>[] = []
      const remoteState = stubAs<AppState>({
        ...mockStore.state!,
        openFiles: [],
        openFile: vi.fn((file: Partial<OpenFile> & { filePath: string }) => {
          openedArgs.push(file)
          return file.filePath
        }),
        setPendingEditorReveal: revealSpy
      })
      expect(
        restoreCrossFileNavigationTarget(remoteState, {
          worktreeId: 'wt-a',
          filePath: SDK_PATH,
          relativePath: SDK_PATH,
          runtimeEnvironmentId: 'env-a',
          line: 5,
          column: 1,
          mode: 'edit',
          externalSource: 'lsp-definition',
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          runtimePairingRevision: 10
        })
      ).toBe(true)
      expect(openedArgs.at(-1)).toMatchObject({
        filePath: SDK_PATH,
        runtimeEnvironmentId: 'env-a',
        readOnly: true,
        lspExternalDefinitionToken: 'tok-runtime-a'
      })

      // 3. Re-pairing runtime A invalidates A's old grant while leaving runtime B intact.
      replaceRuntimeEnvironmentRevisions([
        { id: 'env-a', createdAt: 2, pairingRevision: 20 },
        { id: 'env-b', createdAt: 1, pairingRevision: 10 }
      ])
      expect(lookupExternalDefinitionAllowance(cache, routeA, SDK_PATH)).toBeNull()
      expect(lookupExternalDefinitionAllowance(cache, routeB, SDK_PATH)?.token).toBe(
        'tok-runtime-b'
      )
      expect(
        restoreCrossFileNavigationTarget(remoteState, {
          worktreeId: 'wt-a',
          filePath: SDK_PATH,
          relativePath: SDK_PATH,
          runtimeEnvironmentId: 'env-a',
          line: 5,
          column: 1,
          mode: 'edit',
          externalSource: 'lsp-definition',
          executionHostId: LOCAL_EXECUTION_HOST_ID,
          runtimePairingRevision: 10
        })
      ).toBe(false)
    } finally {
      fakeClient.client.dispose()
    }
  })
})
