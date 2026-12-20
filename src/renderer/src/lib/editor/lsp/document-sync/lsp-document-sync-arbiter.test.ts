import type * as Monaco from 'monaco-editor'
import { URI } from 'monaco-editor/esm/vs/base/common/uri.js'
import { Position } from 'monaco-editor/esm/vs/editor/common/core/position.js'
import { describe, expect, it, vi } from 'vitest'
import {
  disposeUnattachedMonacoModelsByPathPrefixes,
  getDiffSectionMonacoModelPaths,
  getDiffViewerMonacoModelPathPrefixes,
  getDiffViewerMonacoModelPaths,
  type DisposableMonacoModel,
  type MonacoModelRegistry
} from '../../../../components/editor/diff/monaco-view/diff-monaco-model-disposal'
import { LOCAL_LSP_HOST_ROUTE } from '../../../../runtime/lsp/lsp-runtime-client'
import {
  adoptFileByteOrderMark,
  getModelText
} from '../../../../components/editor/model-lifetime/buffer-text/monaco-model-file-text'
import { runLspAwareEditorSave } from '../../../../components/editor/monaco/lsp-aware-editor-save'
import {
  createFakeCancellationToken,
  createFakeLspClient,
  createFakeMonacoHarness,
  createFakeMonacoModel,
  makeTestLspSession
} from '../monaco-bridge/monaco-lsp-bridge-test-harness'
import { MonacoLspCapabilityRegistry } from '../monaco-bridge/monaco-lsp-capability-registry'
import { LspDocumentSyncArbiter } from './lsp-document-sync-arbiter'

const tsCtx = (filePath: string) => ({
  route: LOCAL_LSP_HOST_ROUTE,
  worktree: 'id:wt-1',
  filePath,
  languageId: 'typescript',
  documentUri: `file://${filePath}`
})

const mr = (sl: number, sc: number, el: number, ec: number) => ({
  startLineNumber: sl,
  startColumn: sc,
  endLineNumber: el,
  endColumn: ec
})

const lr = (sl: number, sc: number, el: number, ec: number) => ({
  start: { line: sl, character: sc },
  end: { line: el, character: ec }
})

const pushTsDiag = (
  fake: ReturnType<typeof createFakeLspClient>,
  filePath: string,
  version: number,
  message: string
) =>
  fake.emitPush({
    type: 'diagnostics',
    sessionKey: 'local|/repo|vtsls',
    serverId: 'vtsls',
    filePath,
    documentUri: `file://${filePath}`,
    version,
    diagnostics: [{ range: lr(0, 0, 0, 5), severity: 1, message }]
  })

describe('LspDocumentSyncArbiter (Mode A)', () => {
  it('arbitrates multiple live views under one monotonic version and closes only on last detach', () => {
    const harness = createFakeMonacoHarness()
    const fake = createFakeLspClient()
    fake.setSessions([
      makeTestLspSession('vtsls', ['typescript'], {
        hoverProvider: true,
        semanticTokensProvider: {
          legend: { tokenTypes: ['variable'], tokenModifiers: [] },
          full: true
        }
      })
    ])
    const registry = new MonacoLspCapabilityRegistry({
      monaco: harness.monaco,
      client: fake.client
    })
    const semanticProvider =
      harness.getActiveProvider<Monaco.languages.DocumentSemanticTokensProvider>(
        'semanticTokensFull',
        'typescript'
      )!
    let semanticRefreshCount = 0
    semanticProvider.onDidChange?.(() => {
      semanticRefreshCount += 1
    })
    const arbiter = new LspDocumentSyncArbiter(registry)

    const editorModel = createFakeMonacoModel(
      'vscode-remote://a1b2c3d4e5f60718/repo/src/calc.ts',
      'typescript',
      'export const total = 1;\n',
      5
    )
    const diffModifiedModel = createFakeMonacoModel(
      'diff://modified:tab-1:slot-1:~-:local/repo/src/calc.ts',
      'typescript',
      'export const total = 1;\n',
      1
    )
    harness.models.set(editorModel.uri.toString(), editorModel)
    harness.models.set(diffModifiedModel.uri.toString(), diffModifiedModel)

    const context = tsCtx('/repo/src/calc.ts')

    const editorAttach = arbiter.attachModeAModel({ model: editorModel, context })
    expect(fake.syncedCalls).toEqual([
      {
        worktree: 'id:wt-1',
        filePath: '/repo/src/calc.ts',
        languageId: 'typescript',
        documentUri: 'file:///repo/src/calc.ts',
        syncKind: 'open',
        version: 5,
        text: 'export const total = 1;\n'
      }
    ])

    pushTsDiag(fake, '/repo/src/calc.ts', 5, 'Initial error')

    // Attaching a second live view (Diff modified) reuses open session without duplicate didOpen,
    // triggers a semantic-token refresh so Monaco re-queries the late-attached model,
    // and immediately hydrates cached push diagnostics despite model.getVersionId() === 1.
    const refreshesBeforeSecondary = semanticRefreshCount
    const diffAttach = arbiter.attachModeAModel({ model: diffModifiedModel, context })
    expect(fake.syncedCalls).toHaveLength(1)
    expect(semanticRefreshCount).toBeGreaterThan(refreshesBeforeSecondary)
    expect(arbiter.getActiveViewCount(LOCAL_LSP_HOST_ROUTE, 'file:///repo/src/calc.ts')).toBe(2)
    expect(
      harness.markers.get(diffModifiedModel.uri.toString())?.get('lsp:vtsls')?.[0]?.message
    ).toBe('Initial error')

    // Incremental UTF-16 edit on Diff modified increments shared version 5 -> 6 atomically.
    diffModifiedModel.emitEdit('export const total = 42;\n', mr(1, 22, 1, 23), '42', 1)
    // Mirroring the exact buffer text into editorModel emits no duplicate didChange.
    editorModel.emitEdit('export const total = 42;\n', mr(1, 22, 1, 23), '42', 1)
    expect(fake.syncedCalls).toHaveLength(2)
    expect(fake.syncedCalls[1]).toMatchObject({
      syncKind: 'change',
      version: 6,
      contentChanges: [{ range: lr(0, 21, 0, 22), rangeLength: 1, text: '42' }]
    })

    // Subsequent edit from editorModel advances shared version 6 -> 7 monotonically.
    editorModel.emitEdit('export const total = 420;\n', mr(1, 24, 1, 24), '0', 0)
    diffModifiedModel.emitEdit('export const total = 420;\n', mr(1, 24, 1, 24), '0', 0)
    expect(fake.syncedCalls).toHaveLength(3)
    expect(fake.syncedCalls[2]?.version).toBe(7)
    expect(fake.syncedCalls[2]?.syncKind).toBe('change')

    // Diagnostics pushed at shared version 7 apply to BOTH views despite differing model versions.
    pushTsDiag(fake, '/repo/src/calc.ts', 7, 'Updated warning')
    expect(harness.markers.get(editorModel.uri.toString())?.get('lsp:vtsls')?.[0]?.message).toBe(
      'Updated warning'
    )
    expect(
      harness.markers.get(diffModifiedModel.uri.toString())?.get('lsp:vtsls')?.[0]?.message
    ).toBe('Updated warning')

    // Closing Diff view leaves editor view active: NO didClose sent yet!
    diffAttach.dispose()
    expect(fake.syncedCalls.some((call) => call.syncKind === 'close')).toBe(false)
    expect(arbiter.getActiveViewCount(LOCAL_LSP_HOST_ROUTE, 'file:///repo/src/calc.ts')).toBe(1)

    // Closing the last Mode A view sends didClose once.
    editorAttach.dispose()
    expect(fake.syncedCalls.at(-1)).toEqual({
      worktree: 'id:wt-1',
      filePath: '/repo/src/calc.ts',
      languageId: 'typescript',
      documentUri: 'file:///repo/src/calc.ts',
      syncKind: 'close',
      version: 7
    })

    // Reopening the same path starts above the closed high-water version (8 > 7).
    const reopenModel = createFakeMonacoModel(
      'vscode-remote://a1b2c3d4e5f60718/repo/src/calc.ts',
      'typescript',
      'export const total = 420;\n',
      1
    )
    const reopenAttach = arbiter.attachModeAModel({ model: reopenModel, context })
    expect(fake.syncedCalls.at(-1)?.syncKind).toBe('open')
    expect(fake.syncedCalls.at(-1)?.version).toBe(8)
    reopenAttach.dispose()
    registry.dispose()
  })

  it('preserves real Monaco URI.parse paths and prefix-based unattached Diff model disposal', () => {
    const ownerTabA = 'tab-owner:Alpha/1'
    const ownerTabB = 'tab-owner:Alpha/10'
    const pathsA = getDiffViewerMonacoModelPaths({
      modelKey: 'wt-1:src/views/Panel.tsx',
      modelOwnerKey: ownerTabA,
      originalModelKey: 'wt-1:src/views/Panel.tsx:original:sig',
      modifiedModelKey: 'wt-1:src/views/Panel.tsx:modified:sig:0',
      generationSuffix: ':large-diff-generation:1',
      filePath: '/workspace/app/src/views/Panel.tsx'
    })
    const pathsB = getDiffViewerMonacoModelPaths({
      modelKey: 'wt-1:src/other.rs',
      modelOwnerKey: ownerTabB,
      generationSuffix: '',
      filePath: '/workspace/app/src/other.rs'
    })
    const sectionPaths = getDiffSectionMonacoModelPaths({
      worktreeKey: 'wt-1',
      sectionKey: 'unstaged:src/main.py',
      contentGeneration: 3,
      filePath: '/workspace/app/src/main.py'
    })

    const parsedOrigA = URI.parse(pathsA.originalModelPath)
    const parsedSectionMod = URI.parse(sectionPaths.modifiedModelPath)
    expect(parsedOrigA.path).toBe('/workspace/app/src/views/Panel.tsx')
    expect(URI.joinPath(parsedOrigA, '../Button.tsx').path).toBe(
      '/workspace/app/src/views/Button.tsx'
    )
    expect(parsedSectionMod.path).toBe('/workspace/app/src/main.py')

    const makeDisposable = (raw: string, attached: boolean) => {
      let disposed = false
      const parsed = URI.parse(raw)
      const model: DisposableMonacoModel & { readonly disposed: boolean } = {
        uri: { toString: (skipEncoding?: boolean) => parsed.toString(skipEncoding) },
        isAttachedToEditor: () => attached,
        dispose: () => {
          disposed = true
        },
        get disposed() {
          return disposed
        }
      }
      return model
    }

    const origA = makeDisposable(pathsA.originalModelPath, false)
    const modA = makeDisposable(pathsA.modifiedModelPath, true)
    const origB = makeDisposable(pathsB.originalModelPath, false)
    const registry: MonacoModelRegistry = {
      Uri: { parse: (v) => URI.parse(v) },
      editor: { getModel: () => null, getModels: () => [origA, modA, origB] }
    }
    const attachedSeen: string[] = []
    const prefixesA = getDiffViewerMonacoModelPathPrefixes(ownerTabA)
    disposeUnattachedMonacoModelsByPathPrefixes(
      registry,
      [prefixesA.originalModelPathPrefix, prefixesA.modifiedModelPathPrefix],
      (_m, prefix) => attachedSeen.push(prefix)
    )

    expect(origA.disposed).toBe(true)
    expect(modA.disposed).toBe(false)
    expect(attachedSeen).toEqual([prefixesA.modifiedModelPathPrefix])
    expect(origB.disposed).toBe(false)
  })

  it('remains synced across transient didOpen rejection and preserves newer edits across async snapshot saves', async () => {
    const harness = createFakeMonacoHarness()
    const fake = createFakeLspClient(async () => ({
      responses: [
        { serverId: 'vtsls', sessionKey: 'local|/repo|vtsls', result: { contents: 'ok-hover' } }
      ]
    }))
    vi.spyOn(fake.client, 'syncDocument').mockRejectedValueOnce(new Error('transient disconnect'))
    fake.setSessions([
      makeTestLspSession('vtsls', ['typescript'], {
        hoverProvider: true,
        semanticTokensProvider: {
          legend: { tokenTypes: ['variable'], tokenModifiers: [] },
          full: true
        }
      })
    ])
    const registry = new MonacoLspCapabilityRegistry({
      monaco: harness.monaco,
      client: fake.client
    })
    const arbiter = new LspDocumentSyncArbiter(registry)
    const model = createFakeMonacoModel('file:///repo/src/ro.ts', 'typescript', 'const v = 1;\n', 1)
    harness.models.set(model.uri.toString(), model)
    const attach = arbiter.attachModeAModel({ model, context: tsCtx('/repo/src/ro.ts') })
    await Promise.resolve()

    expect(arbiter.isModelSynced(LOCAL_LSP_HOST_ROUTE, 'file:///repo/src/ro.ts', model)).toBe(true)
    const hover = harness.getActiveProvider<Monaco.languages.HoverProvider>('hover', 'typescript')!
    expect(
      (await hover.provideHover(model, new Position(1, 7), createFakeCancellationToken().token))
        ?.contents[0]?.value
    ).toBe('ok-hover')
    pushTsDiag(fake, '/repo/src/ro.ts', 1, 'recovered-diag')
    expect(harness.markers.get(model.uri.toString())?.get('lsp:vtsls')?.[0]?.message).toBe(
      'recovered-diag'
    )

    model.emitEdit('const v = 2;\n', mr(1, 11, 1, 12), '2', 1)
    attach.notifySave('const v = 1;\n', { isAsyncSnapshot: true })
    expect(arbiter.isModelSynced(LOCAL_LSP_HOST_ROUTE, 'file:///repo/src/ro.ts', model)).toBe(true)
    expect(fake.syncedCalls.at(-1)).toMatchObject({
      syncKind: 'save',
      version: 1,
      savedVersion: 1,
      text: 'const v = 1;\n'
    })

    attach.dispose()
    registry.dispose()
  })

  it('keeps UTF-8 BOM saves synced, skips didSave when persistence fails, and prevents delayed async saves from rewinding newer edits', async () => {
    const harness = createFakeMonacoHarness()
    const fake = createFakeLspClient()
    const registry = new MonacoLspCapabilityRegistry({
      monaco: harness.monaco,
      client: fake.client
    })
    const arbiter = new LspDocumentSyncArbiter(registry)

    // 1. BOM-bearing model: disk save carries UTF-8 BOM, LSP receives BOM-less model text with zero spurious didChange.
    const bomModel = createFakeMonacoModel('file:///repo/src/bom.ts', 'typescript', '', 1)
    const cleanInitial = adoptFileByteOrderMark(bomModel, '\uFEFFconst x = 1;\n')
    bomModel.emitEdit(cleanInitial, mr(1, 1, 1, 1), cleanInitial, 0)
    harness.models.set(bomModel.uri.toString(), bomModel)
    const bomAttach = arbiter.attachModeAModel({
      model: bomModel,
      context: tsCtx('/repo/src/bom.ts')
    })
    const callsBeforeBomSave = fake.syncedCalls.length

    const diskPayloads: string[] = []
    await runLspAwareEditorSave({
      diskContent: getModelText(bomModel),
      getModel: () => bomModel,
      captureSaveSnapshot: bomAttach.captureSaveSnapshot,
      notifySave: bomAttach.notifySave,
      onSave: async (diskContent) => {
        diskPayloads.push(diskContent)
        return true
      }
    })

    expect(diskPayloads).toEqual(['\uFEFFconst x = 1;\n'])
    expect(fake.syncedCalls.slice(callsBeforeBomSave)).toEqual([
      expect.objectContaining({
        syncKind: 'save',
        version: bomAttach.getSyncedVersion(),
        savedVersion: bomAttach.getSyncedVersion(),
        text: 'const x = 1;\n'
      })
    ])
    expect(arbiter.isModelSynced(LOCAL_LSP_HOST_ROUTE, 'file:///repo/src/bom.ts', bomModel)).toBe(
      true
    )

    // 2. Failed / declined / rejected saves must never emit syncKind: 'save'.
    const callsBeforeFailedSaves = fake.syncedCalls.length
    await runLspAwareEditorSave({
      diskContent: getModelText(bomModel),
      getModel: () => bomModel,
      captureSaveSnapshot: bomAttach.captureSaveSnapshot,
      notifySave: bomAttach.notifySave,
      onSave: async () => false
    })
    await runLspAwareEditorSave({
      diskContent: getModelText(bomModel),
      getModel: () => bomModel,
      captureSaveSnapshot: bomAttach.captureSaveSnapshot,
      notifySave: bomAttach.notifySave,
      onSave: async () => {
        throw new Error('disk conflict')
      }
    })
    runLspAwareEditorSave({
      diskContent: getModelText(bomModel),
      getModel: () => bomModel,
      captureSaveSnapshot: bomAttach.captureSaveSnapshot,
      notifySave: bomAttach.notifySave,
      onSave: () => false
    })
    expect(fake.syncedCalls.length).toBe(callsBeforeFailedSaves)

    // 3. Delayed async save: save A begins at v1, newer edit B lands at v2 before save A settles.
    const savedVersionAtStart = bomAttach.getSyncedVersion()
    let finishSaveA!: (ok: boolean) => void
    const pendingSaveA = runLspAwareEditorSave({
      diskContent: getModelText(bomModel),
      getModel: () => bomModel,
      captureSaveSnapshot: bomAttach.captureSaveSnapshot,
      notifySave: bomAttach.notifySave,
      onSave: () =>
        new Promise<boolean>((resolve) => {
          finishSaveA = resolve
        })
    })
    bomModel.emitEdit('const x = 2;\n', mr(1, 11, 1, 12), '2', 1)
    const callsBeforeSaveASettles = fake.syncedCalls.length
    finishSaveA(true)
    await pendingSaveA

    expect(fake.syncedCalls.slice(callsBeforeSaveASettles)).toEqual([
      expect.objectContaining({
        syncKind: 'save',
        version: savedVersionAtStart,
        savedVersion: savedVersionAtStart,
        text: 'const x = 1;\n'
      })
    ])
    expect(bomAttach.getSyncedVersion()).toBe(savedVersionAtStart + 1)
    expect(arbiter.isModelSynced(LOCAL_LSP_HOST_ROUTE, 'file:///repo/src/bom.ts', bomModel)).toBe(
      true
    )

    bomAttach.dispose()
    registry.dispose()
  })

  it('suppresses stale saves on runtimes lacking staleSaveVersion support (#07) and binds post-save didSave to the original attachment + committed receipt (#17)', async () => {
    const harness = createFakeMonacoHarness()
    const legacyFake = createFakeLspClient(undefined, { supportsStaleSaveVersion: () => false })
    const legacyRegistry = new MonacoLspCapabilityRegistry({
      monaco: harness.monaco,
      client: legacyFake.client
    })
    const legacyArbiter = new LspDocumentSyncArbiter(legacyRegistry)

    const modelA = createFakeMonacoModel('file:///repo/src/a.ts', 'typescript', 'const a = 1', 1)
    harness.models.set(modelA.uri.toString(), modelA)
    const attachA = legacyArbiter.attachModeAModel({
      model: modelA,
      context: tsCtx('/repo/src/a.ts')
    })
    const snapA1 = attachA.captureSaveSnapshot()!
    modelA.emitEdit('const a = 2', mr(1, 11, 1, 12), '2', 1)
    const callsBeforeStale = legacyFake.syncedCalls.length
    attachA.notifySave(snapA1.text, { isAsyncSnapshot: true, savedVersion: snapA1.version })
    expect(legacyFake.syncedCalls.length).toBe(callsBeforeStale)
    expect(attachA.getSyncedVersion()).toBe(2)
    attachA.dispose()
    legacyRegistry.dispose()

    // Bound attachment + committed receipt test (#17).
    const fake = createFakeLspClient()
    const registry = new MonacoLspCapabilityRegistry({
      monaco: harness.monaco,
      client: fake.client
    })
    const arbiter = new LspDocumentSyncArbiter(registry)

    const file1 = createFakeMonacoModel('file:///repo/src/one.ts', 'typescript', 'const x = 1', 1)
    const file2 = createFakeMonacoModel('file:///repo/src/two.ts', 'typescript', 'const y = 2', 1)
    harness.models.set(file1.uri.toString(), file1)
    harness.models.set(file2.uri.toString(), file2)

    let currentAttachment = arbiter.attachModeAModel({
      model: file1,
      context: tsCtx('/repo/src/one.ts')
    })

    // 1. Committed receipt (e.g. final-newline edit during save) updates LSP didSave to actual v2 text/version.
    const callsBeforeReceiptSave = fake.syncedCalls.length
    await runLspAwareEditorSave({
      diskContent: 'const x = 1',
      getModel: () => file1,
      captureSaveSnapshot: () => currentAttachment.captureSaveSnapshot(),
      onSave: async (_content, options) => {
        file1.emitEdit('const x = 1\n', mr(1, 12, 1, 12), '\n', 0)
        const preWrite = options?.capturePreWriteLspSnapshot?.()
        expect(preWrite).toEqual({ text: 'const x = 1\n', version: 2 })
        options?.onCommitted?.({
          fileId: '/repo/src/one.ts',
          filePath: '/repo/src/one.ts',
          recordId: '/repo/src/one.ts',
          diskText: 'const x = 1\n',
          modelText: 'const x = 1\n',
          syncedVersion: preWrite?.version
        })
        return true
      }
    })
    expect(fake.syncedCalls.slice(callsBeforeReceiptSave)).toEqual([
      expect.objectContaining({ syncKind: 'change', version: 2 }),
      expect.objectContaining({
        syncKind: 'save',
        filePath: '/repo/src/one.ts',
        version: 2,
        savedVersion: 2,
        text: 'const x = 1\n'
      })
    ])

    // 2. Swapping attachmentRef while save is in flight must NEVER fire didSave onto the new file's attachment.
    let resolveSwapSave!: (ok: boolean) => void
    const swapSave = runLspAwareEditorSave({
      diskContent: 'const x = 1\n',
      getModel: () => file1,
      captureSaveSnapshot: () => currentAttachment.captureSaveSnapshot(),
      onSave: () =>
        new Promise<boolean>((resolve) => {
          resolveSwapSave = resolve
        })
    })
    currentAttachment.dispose()
    currentAttachment = arbiter.attachModeAModel({
      model: file2,
      context: tsCtx('/repo/src/two.ts')
    })
    const callsBeforeResolve = fake.syncedCalls.length
    resolveSwapSave(true)
    await swapSave
    expect(fake.syncedCalls.slice(callsBeforeResolve)).toEqual([])

    currentAttachment.dispose()
    registry.dispose()
  })
})
