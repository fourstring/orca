// @vitest-environment happy-dom
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getDiskBaselineSignature } from '../../../../../../shared/file-write/disk-baseline-signature'
import type { LspApplyWorkspaceEditParams } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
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
import { buildMonacoWorkspaceEditOrCustom } from '../monaco-bridge/lsp-workspace-edit-bridge'
import { createFakeLspClient } from '../monaco-bridge/monaco-lsp-bridge-test-harness'
import { MonacoLspCapabilityRegistry } from '../monaco-bridge/monaco-lsp-capability-registry'
import {
  patchStandaloneBulkEditServiceInstance,
  type BulkEditApplyResult
} from './monaco-custom-bulk-edit-interceptor'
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
const tEdit = (uri: string, sl: number, sc: number, el: number, ec: number, newText: string) => ({
  textDocument: { uri, version: null },
  edits: [{ range: r(sl, sc, el, ec), newText }]
})

function trackModel(text: string, language: string, uriStr: string): monaco.editor.ITextModel {
  const model = monaco.editor.createModel(text, language, monaco.Uri.parse(uriStr))
  createdModels.push(model)
  return model
}

function makeEditTab(
  filePath: string,
  rel: string,
  wtId: string,
  extra?: Partial<OpenFile>
): OpenFile {
  return {
    id: filePath,
    filePath,
    relativePath: rel,
    worktreeId: wtId,
    language: 'typescript',
    isDirty: false,
    mode: 'edit',
    ...extra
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

describe('OrcaWorkspaceBulkEditService Round 2 invariants', () => {
  it('remaps open buffers nested inside a renamed directory and ignores legacy changes when documentChanges is present', async () => {
    unregisterModelRegistry = editorModelRegistry.register(monaco)
    const repo = { ...makeRepo(), path: '/repo', displayName: 'repo' }
    const wt = makeWorktree('wt-dir-rename', 'repo', { path: '/repo', isMainWorktree: true })
    const initialContent = 'export const featureFlag = false;\n'
    const nestedTab = makeEditTab('/repo/dir1/sub/a.ts', 'dir1/sub/a.ts', wt.id, {
      lastKnownDiskSignature: getDiskBaselineSignature(initialContent)
    })

    useAppStore.setState({
      repos: [repo],
      worktreesByRepo: { [repo.id]: [wt] },
      activeWorktreeId: wt.id,
      openFiles: [nestedTab],
      activeFileId: nestedTab.id,
      activeFileIdByWorktree: { [wt.id]: nestedTab.id },
      editorDrafts: {}
    })
    main = await drawTabsFromMain(useAppStore)
    const nestedModel = trackModel(
      initialContent,
      'typescript',
      editorTabModelUri(useAppStore.getState(), nestedTab, monaco.Uri)
    )
    const diskCalls: LspApplyWorkspaceEditParams[] = []
    const fake = createFakeLspClient()
    fake.client.applyWorkspaceEdit = vi.fn(async (_route, params) => {
      diskCalls.push(params)
      return {
        applied: true,
        modifiedDiskPaths: [],
        createdPaths: [],
        deletedPaths: [],
        renamedPaths: [{ fromPath: '/repo/dir1', toPath: '/repo/dir2' }]
      }
    })

    const registry = new MonacoLspCapabilityRegistry({ monaco, client: fake.client })
    const context = {
      route: LOCAL_LSP_HOST_ROUTE,
      worktree: `id:${wt.id}`,
      filePath: nestedTab.filePath,
      languageId: 'typescript',
      documentUri: 'file:///repo/dir1/sub/a.ts'
    }
    registry.registerModelContext(nestedModel.uri.toString(), context)

    const applied = await registry.getWorkspaceEditApplier()!({
      context,
      model: nestedModel,
      label: 'Move dir1 to dir2',
      edit: {
        documentChanges: [
          { kind: 'rename', oldUri: 'file:///repo/dir1', newUri: 'file:///repo/dir2' },
          tEdit('file:///repo/dir2/sub/a.ts', 0, 27, 0, 32, 'true')
        ],
        changes: {
          'file:///repo/dir1/sub/a.ts': [{ range: r(0, 0, 0, 6), newText: 'SHOULD_BE_IGNORED' }]
        }
      }
    })

    expect(applied).toBe(true)
    await main.settle()
    expect(diskCalls).toHaveLength(1)
    expect(diskCalls[0]?.openBufferPaths).toEqual(['/repo/dir1/sub/a.ts'])
    expect(diskCalls[0]?.preconditions).toEqual([
      {
        filePath: '/repo/dir1/sub/a.ts',
        expectedSha256: getDiskBaselineSignature(initialContent)
      }
    ])
    expect(nestedModel.getValue()).toBe('export const featureFlag = true;\n')

    const nextTab = useAppStore
      .getState()
      .openFiles.find((f) => f.filePath === '/repo/dir2/sub/a.ts')
    expect(nextTab?.relativePath).toBe('dir2/sub/a.ts')
    expect(nextTab?.isDirty).toBe(true)
    registry.dispose()
  })

  it('honors changeAnnotations needsConfirmation and propagates accurate isApplied from patched IBulkEditService', async () => {
    unregisterModelRegistry = editorModelRegistry.register(monaco)
    const model = trackModel('export const count = 1;\n', 'typescript', 'file:///repo/src/item.ts')
    const fake = createFakeLspClient()
    const registry = new MonacoLspCapabilityRegistry({ monaco, client: fake.client })
    const context = {
      route: LOCAL_LSP_HOST_ROUTE,
      worktree: 'id:wt-confirm',
      filePath: '/repo/src/item.ts',
      languageId: 'typescript',
      documentUri: 'file:///repo/src/item.ts'
    }
    registry.registerModelContext(model.uri.toString(), context)

    let allowConfirmation = false
    const confirmCalls: string[] = []
    const service = new OrcaWorkspaceBulkEditService({
      registry,
      confirmAnnotatedEdit: (annotations) => {
        confirmCalls.push(...annotations.map((a) => a.label))
        return allowConfirmation
      }
    })
    registry.setWorkspaceEditApplier(service.asApplier())

    const fakeBulkService = {
      apply: async (
        _editsIn: monaco.languages.WorkspaceEdit | unknown[],
        _options?: unknown
      ): Promise<BulkEditApplyResult> => ({ ariaSummary: '', isApplied: false })
    }
    patchStandaloneBulkEditServiceInstance(fakeBulkService)

    const annotatedEdit = {
      documentChanges: [
        {
          textDocument: { uri: 'file:///repo/src/item.ts', version: null },
          edits: [{ range: r(0, 21, 0, 22), newText: '2', annotationId: 'confirm-1' }]
        }
      ],
      changeAnnotations: {
        'confirm-1': { label: 'Potentially unsafe rename in comments', needsConfirmation: true }
      }
    }
    const deps = {
      monaco,
      client: fake.client,
      allowanceCache: registry.allowanceCache,
      resolveModelContext: (m: monaco.editor.ITextModel) => registry.resolveModelLspContext(m),
      resolveOpenModelUri: (u: string) => monaco.Uri.parse(u),
      getWorkspaceEditApplier: () => registry.getWorkspaceEditApplier()
    }
    const wsEdit = buildMonacoWorkspaceEditOrCustom(
      deps,
      model,
      context,
      annotatedEdit,
      'Rename count'
    )
    expect(await fakeBulkService.apply(wsEdit)).toEqual({ ariaSummary: '', isApplied: false })
    expect(confirmCalls).toEqual(['Potentially unsafe rename in comments'])
    expect(model.getValue()).toBe('export const count = 1;\n')
    allowConfirmation = true
    const accepted = await fakeBulkService.apply(wsEdit)
    expect(accepted.isApplied).toBe(true)
    expect(accepted.ariaSummary).toContain('Potentially unsafe rename in comments')
    expect(model.getValue()).toBe('export const count = 2;\n')
    registry.dispose()
  })

  it('renders portal-mounted shadcn Dialog for needsConfirmation and skips open buffers whose versionId drifted during disk RPC', async () => {
    unregisterModelRegistry = editorModelRegistry.register(monaco)
    const modelA = trackModel('export const a = 1;\n', 'typescript', 'file:///repo/src/a.ts')
    const modelB = trackModel('export const b = 1;\n', 'typescript', 'file:///repo/src/b.ts')
    const fake = createFakeLspClient()
    const toasts: string[] = []
    const registry = new MonacoLspCapabilityRegistry({ monaco, client: fake.client })
    const ctxA = {
      route: LOCAL_LSP_HOST_ROUTE,
      worktree: 'id:wt-dialog',
      filePath: '/repo/src/a.ts',
      languageId: 'typescript',
      documentUri: 'file:///repo/src/a.ts'
    }
    registry.registerModelContext(modelA.uri.toString(), ctxA)
    registry.registerModelContext(modelB.uri.toString(), {
      ...ctxA,
      filePath: '/repo/src/b.ts',
      documentUri: 'file:///repo/src/b.ts'
    })

    const service = new OrcaWorkspaceBulkEditService({
      registry,
      onConflictToast: (msg) => toasts.push(msg)
    })

    const dialogEdit = {
      documentChanges: [
        {
          textDocument: { uri: 'file:///repo/src/a.ts', version: null },
          edits: [{ range: r(0, 17, 0, 18), newText: '9', annotationId: 'ann-1' }]
        }
      ],
      changeAnnotations: {
        'ann-1': { label: 'Confirm macro update', needsConfirmation: true }
      }
    }

    const pendingCancel = service.applyWorkspaceEdit({
      context: ctxA,
      model: modelA,
      edit: dialogEdit,
      label: 'Macro Refactor'
    })
    await vi.waitFor(() => {
      expect(document.body.querySelector('[data-dialog-cancel]')).not.toBeNull()
    })
    expect(document.body.querySelector('[data-slot="dialog-content"]')?.textContent).toContain(
      'Confirm macro update'
    )
    document.body.querySelector<HTMLButtonElement>('[data-dialog-cancel]')?.click()
    expect(await pendingCancel).toBe(false)
    expect(modelA.getValue()).toBe('export const a = 1;\n')

    fake.client.applyWorkspaceEdit = vi.fn(async () => {
      modelB.setValue('export const b = 777; // user typed concurrently\n')
      return {
        applied: true,
        modifiedDiskPaths: ['/repo/src/disk.ts'],
        createdPaths: [],
        deletedPaths: [],
        renamedPaths: []
      }
    })
    const driftRes = await service.applyWorkspaceEdit({
      context: ctxA,
      model: modelA,
      edit: {
        documentChanges: [
          tEdit('file:///repo/src/a.ts', 0, 17, 0, 18, '5'),
          tEdit('file:///repo/src/b.ts', 0, 17, 0, 18, '5'),
          tEdit('file:///repo/src/disk.ts', 0, 0, 0, 1, 'x')
        ]
      }
    })
    expect(driftRes).toBe(true)
    expect(modelA.getValue()).toBe('export const a = 5;\n')
    expect(modelB.getValue()).toBe('export const b = 777; // user typed concurrently\n')
    expect(toasts.some((msg) => msg.includes('/repo/src/b.ts'))).toBe(true)
    registry.dispose()
  })

  it('validates VersionedTextDocumentIdentifier against LSP synced version when Monaco versionId differs after tab re-attach', async () => {
    const fake = createFakeLspClient()
    const registry = new MonacoLspCapabilityRegistry({ monaco, client: fake.client })
    const modelA = trackModel(
      'fn main() { compute_total(); }\n',
      'rust',
      'file:///repo/src/main.rs'
    )
    expect(modelA.getVersionId()).toBe(1)
    const ctxA = {
      route: LOCAL_LSP_HOST_ROUTE,
      worktree: '/repo',
      filePath: '/repo/src/main.rs',
      languageId: 'rust',
      documentUri: 'file:///repo/src/main.rs',
      getSyncedVersion: () => 2,
      isModelContentSynced: () => true
    }
    registry.registerModelContext(modelA.uri.toString(), ctxA)
    const toasts: string[] = []
    const service = new OrcaWorkspaceBulkEditService({
      registry,
      onConflictToast: (msg) => toasts.push(msg)
    })

    const applied = await service.applyWorkspaceEdit({
      context: ctxA,
      model: modelA,
      edit: {
        documentChanges: [
          {
            textDocument: { uri: 'file:///repo/src/main.rs', version: 2 },
            edits: [{ range: r(0, 12, 0, 25), newText: 'calculate_sum' }]
          }
        ]
      }
    })
    expect(applied).toBe(true)
    expect(toasts).toEqual([])
    expect(modelA.getValue()).toBe('fn main() { calculate_sum(); }\n')
    registry.dispose()
  })
})
