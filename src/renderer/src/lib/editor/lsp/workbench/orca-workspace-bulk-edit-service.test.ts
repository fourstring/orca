// @vitest-environment happy-dom
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  LspApplyWorkspaceEditParams,
  LspApplyWorkspaceEditResult
} from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { getDiffViewerMonacoModelPaths } from '@/components/editor/diff/monaco-view/diff-monaco-model-disposal'
import { editorTabModelUri } from '@/components/editor/save/queue/editor-code-view-tab'
import {
  makeRepo,
  makeWorktree
} from '@/components/worktree-jump/worktree-jump-palette-test-fixtures'
import { editorModelRegistry } from '@/lib/editor/monaco/editor-model-registry'
import { LOCAL_LSP_HOST_ROUTE } from '@/runtime/lsp/lsp-runtime-client'
import { useAppStore } from '@/store/index'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import {
  drawTabsFromMain,
  type TabsDrawnFromMain
} from '@/store/slices/tabs/tabs-drawn-from-main.test-fixture'
import { createFakeLspClient } from '../monaco-bridge/monaco-lsp-bridge-test-harness'
import { MonacoLspCapabilityRegistry } from '../monaco-bridge/monaco-lsp-capability-registry'
import { OrcaWorkspaceBulkEditService } from './orca-workspace-bulk-edit-service'

vi.mock('@/runtime/rpc/calls/runtime-rpc-call', async (importOriginal) =>
  (
    await import('@/runtime/workspace-layout/testing/layout-apply-test-transport.test-fixture')
  ).runtimeRpcClientWithLayoutApply(await importOriginal())
)
vi.mock('@/runtime/workspace-layout/frames/runtime-layout-client', async (importOriginal) =>
  (
    await import('@/runtime/workspace-layout/testing/layout-apply-test-transport.test-fixture')
  ).runtimeLayoutClientWithTestFrames(await importOriginal())
)

const createdModels: monaco.editor.ITextModel[] = []
let unregisterModelRegistry: (() => void) | null = null
let main: TabsDrawnFromMain | null = null
const r = (sl: number, sc: number, el: number, ec: number) => ({
  start: { line: sl, character: sc },
  end: { line: el, character: ec }
})

function trackModel(text: string, language: string, uriStr: string): monaco.editor.ITextModel {
  const model = monaco.editor.createModel(text, language, monaco.Uri.parse(uriStr))
  createdModels.push(model)
  return model
}

function makeEditTab(filePath: string, relativePath: string, worktreeId: string): OpenFile {
  return {
    id: filePath,
    filePath,
    relativePath,
    worktreeId,
    language: 'typescript',
    isDirty: false,
    mode: 'edit'
  }
}

afterEach(() => {
  main?.close()
  main = null
  unregisterModelRegistry?.()
  unregisterModelRegistry = null
  while (createdModels.length > 0) {
    createdModels.pop()?.dispose()
  }
})

describe('OrcaWorkspaceBulkEditService', () => {
  it('aborts before mutating open buffers when host disk applyWorkspaceEdit reports a conflict', async () => {
    unregisterModelRegistry = editorModelRegistry.register(monaco)
    const repo = { ...makeRepo(), path: '/repo', displayName: 'repo' }
    const wt = makeWorktree('wt-conflict', 'repo', { path: '/repo', isMainWorktree: true })
    const openTab = makeEditTab('/repo/src/main.ts', 'src/main.ts', wt.id)
    useAppStore.setState({
      repos: [repo],
      worktreesByRepo: { [repo.id]: [wt] },
      activeWorktreeId: wt.id,
      openFiles: [openTab],
      editorDrafts: {}
    })

    const openModel = trackModel(
      'export const count = 1;\n',
      'typescript',
      editorTabModelUri(useAppStore.getState(), openTab, monaco.Uri)
    )
    const fake = createFakeLspClient()
    fake.client.applyWorkspaceEdit = vi.fn(async (): Promise<LspApplyWorkspaceEditResult> => ({
      applied: false,
      modifiedDiskPaths: [],
      createdPaths: [],
      deletedPaths: [],
      renamedPaths: [],
      conflictReason: 'Disk precondition failed: SHA-256 mismatch at /repo/src/disk.ts'
    }))

    const toasts: string[] = []
    const registry = new MonacoLspCapabilityRegistry({ monaco, client: fake.client })
    const context = {
      route: LOCAL_LSP_HOST_ROUTE,
      worktree: `id:${wt.id}`,
      filePath: openTab.filePath,
      languageId: 'typescript',
      documentUri: 'file:///repo/src/main.ts'
    }
    registry.registerModelContext(openModel.uri.toString(), context)

    const service = new OrcaWorkspaceBulkEditService({
      registry,
      onConflictToast: (msg) => toasts.push(msg)
    })
    const applied = await service.applyWorkspaceEdit({
      context,
      model: openModel,
      edit: {
        changes: {
          'file:///repo/src/main.ts': [{ range: r(0, 13, 0, 18), newText: 'total' }],
          'file:///repo/src/disk.ts': [{ range: r(0, 0, 0, 5), newText: 'total' }]
        }
      }
    })

    expect(applied).toBe(false)
    expect(openModel.getValue()).toBe('export const count = 1;\n')
    expect(useAppStore.getState().openFiles[0]?.isDirty).toBe(false)
    expect(toasts).toEqual(['Disk precondition failed: SHA-256 mismatch at /repo/src/disk.ts'])
    registry.dispose()
  })

  it('rejects stale textDocument.version on an open buffer before dispatching disk RPC', async () => {
    unregisterModelRegistry = editorModelRegistry.register(monaco)
    const openModel = trackModel('const stale = 1;\n', 'typescript', 'file:///repo/src/stale.ts')
    const fake = createFakeLspClient()
    const applySpy = vi.fn(fake.client.applyWorkspaceEdit)
    fake.client.applyWorkspaceEdit = applySpy

    const toasts: string[] = []
    const registry = new MonacoLspCapabilityRegistry({ monaco, client: fake.client })
    const context = {
      route: LOCAL_LSP_HOST_ROUTE,
      worktree: 'id:wt-1',
      filePath: '/repo/src/stale.ts',
      languageId: 'typescript',
      documentUri: 'file:///repo/src/stale.ts'
    }
    registry.registerModelContext(openModel.uri.toString(), context)

    const service = new OrcaWorkspaceBulkEditService({
      registry,
      onConflictToast: (msg) => toasts.push(msg)
    })
    const applied = await service.applyWorkspaceEdit({
      context,
      model: openModel,
      edit: {
        documentChanges: [
          {
            textDocument: { uri: 'file:///repo/src/stale.ts', version: 999 },
            edits: [{ range: r(0, 6, 0, 11), newText: 'fresh' }]
          },
          { kind: 'create', uri: 'file:///repo/src/new.ts' }
        ]
      }
    })

    expect(applied).toBe(false)
    expect(applySpy).not.toHaveBeenCalled()
    expect(openModel.getValue()).toBe('const stale = 1;\n')
    expect(toasts[0]).toContain('expected v999')
    registry.dispose()
  })

  it('atomically updates ordinary and editable diff models with undo stops, skips openBufferPaths on disk, and remaps renamed open tabs', async () => {
    unregisterModelRegistry = editorModelRegistry.register(monaco)
    const repo = { ...makeRepo(), path: '/repo', displayName: 'repo' }
    const wt = makeWorktree('wt-rename', 'repo', { path: '/repo', isMainWorktree: true })
    const mainTab = makeEditTab('/repo/src/budget.ts', 'src/budget.ts', wt.id)
    const diffTab: OpenFile = {
      id: `diff::${wt.id}::unstaged::src/budget.ts`,
      filePath: '/repo/src/budget.ts',
      relativePath: 'src/budget.ts',
      worktreeId: wt.id,
      language: 'typescript',
      isDirty: false,
      diffSource: 'unstaged',
      mode: 'diff'
    }
    const movingTab = makeEditTab('/repo/src/old-ledger.ts', 'src/old-ledger.ts', wt.id)

    useAppStore.setState({
      repos: [repo],
      worktreesByRepo: { [repo.id]: [wt] },
      activeWorktreeId: wt.id,
      openFiles: [mainTab, diffTab, movingTab],
      activeFileId: movingTab.id,
      activeFileIdByWorktree: { [wt.id]: movingTab.id },
      editorDrafts: {}
    })
    main = await drawTabsFromMain(useAppStore)

    const state = useAppStore.getState()
    const mainModel = trackModel(
      'export function calcBudget() {\n  return 100;\n}\n',
      'typescript',
      editorTabModelUri(state, mainTab, monaco.Uri)
    )
    const diffPaths = getDiffViewerMonacoModelPaths({
      modelKey: diffTab.id,
      modelOwnerKey: diffTab.id,
      generationSuffix: ':0'
    })
    const diffModifiedModel = trackModel(
      'export function calcBudget() {\n  return 100;\n}\n',
      'typescript',
      diffPaths.modifiedModelPath
    )
    const movingModel = trackModel(
      'import { calcBudget } from "./budget";\nexport const v = calcBudget();\n',
      'typescript',
      editorTabModelUri(state, movingTab, monaco.Uri)
    )

    const capturedDiskCalls: LspApplyWorkspaceEditParams[] = []
    const fake = createFakeLspClient()
    fake.client.applyWorkspaceEdit = vi.fn(async (_route, params) => {
      capturedDiskCalls.push(params)
      return {
        applied: true,
        modifiedDiskPaths: ['/repo/src/unopened.ts'],
        createdPaths: [],
        deletedPaths: [],
        renamedPaths: [{ fromPath: '/repo/src/old-ledger.ts', toPath: '/repo/src/new-ledger.ts' }]
      }
    })

    const registry = new MonacoLspCapabilityRegistry({ monaco, client: fake.client })
    const mainCtx = {
      route: LOCAL_LSP_HOST_ROUTE,
      worktree: `id:${wt.id}`,
      filePath: mainTab.filePath,
      languageId: 'typescript',
      documentUri: 'file:///repo/src/budget.ts'
    }
    registry.registerModelContext(mainModel.uri.toString(), mainCtx)

    const ok = await registry.getWorkspaceEditApplier()!({
      context: mainCtx,
      model: mainModel,
      label: 'Rename calcBudget to computeBudget',
      edit: {
        documentChanges: [
          {
            textDocument: { uri: 'file:///repo/src/budget.ts', version: mainModel.getVersionId() },
            edits: [{ range: r(0, 16, 0, 26), newText: 'computeBudget' }]
          },
          {
            textDocument: { uri: 'file:///repo/src/old-ledger.ts', version: null },
            edits: [
              { range: r(0, 9, 0, 19), newText: 'computeBudget' },
              { range: r(1, 17, 1, 27), newText: 'computeBudget' }
            ]
          },
          {
            textDocument: { uri: 'file:///repo/src/unopened.ts', version: null },
            edits: [{ range: r(0, 0, 0, 10), newText: 'computeBudget' }]
          },
          {
            kind: 'rename',
            oldUri: 'file:///repo/src/old-ledger.ts',
            newUri: 'file:///repo/src/new-ledger.ts'
          }
        ]
      }
    })

    expect(ok).toBe(true)
    await main.settle()
    expect(capturedDiskCalls).toHaveLength(1)
    expect(capturedDiskCalls[0]?.openBufferPaths?.sort()).toEqual([
      '/repo/src/budget.ts',
      '/repo/src/old-ledger.ts'
    ])
    expect(mainModel.getValue()).toBe('export function computeBudget() {\n  return 100;\n}\n')
    expect(diffModifiedModel.getValue()).toBe(
      'export function computeBudget() {\n  return 100;\n}\n'
    )
    expect(movingModel.getValue()).toBe(
      'import { computeBudget } from "./budget";\nexport const v = computeBudget();\n'
    )

    const nextState = useAppStore.getState()
    const renamedTab = nextState.openFiles.find((f) => f.filePath === '/repo/src/new-ledger.ts')
    expect(renamedTab?.relativePath).toBe('src/new-ledger.ts')
    expect(renamedTab?.isDirty).toBe(true)
    expect(nextState.editorDrafts[renamedTab!.id]).toContain('computeBudget()')

    mainModel.undo()
    expect(mainModel.getValue()).toBe('export function calcBudget() {\n  return 100;\n}\n')
    registry.dispose()
  })
})
