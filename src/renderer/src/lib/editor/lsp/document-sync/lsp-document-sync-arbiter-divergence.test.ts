import type * as Monaco from 'monaco-editor'
import { Position } from 'monaco-editor/esm/vs/editor/common/core/position.js'
import { describe, expect, it } from 'vitest'
import type { LspSyncDocumentParams } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  LOCAL_LSP_HOST_ROUTE,
  type LspRuntimeClient
} from '../../../../runtime/lsp/lsp-runtime-client'
import {
  createFakeCancellationToken,
  createFakeLspClient,
  createFakeMonacoHarness,
  createFakeMonacoModel,
  makeTestLspSession
} from '../monaco-bridge/monaco-lsp-bridge-test-harness'
import { MonacoLspCapabilityRegistry } from '../monaco-bridge/monaco-lsp-capability-registry'
import { LspDocumentSyncArbiter } from './lsp-document-sync-arbiter'

const tsContext = (filePath: string) => ({
  route: LOCAL_LSP_HOST_ROUTE,
  worktree: 'id:wt-1',
  filePath,
  languageId: 'typescript',
  documentUri: `file://${filePath}`
})

describe('LspDocumentSyncArbiter divergence, save-transform, and URI target invariants', () => {
  it('preserves dirty primary buffer on secondary attach, replays synced text, and gates diagnostics by matching text (B1, B3)', () => {
    const harness = createFakeMonacoHarness()
    const fake = createFakeLspClient()
    let latestGetText: (() => string) | undefined
    const origSync = fake.client.syncDocument.bind(fake.client)
    const wrappedClient: LspRuntimeClient = Object.assign(
      Object.create(Object.getPrototypeOf(fake.client)),
      fake.client,
      {
        syncDocument: (
          route: typeof LOCAL_LSP_HOST_ROUTE,
          params: LspSyncDocumentParams,
          options?: { getText?: () => string }
        ) => {
          if (options?.getText) {
            latestGetText = options.getText
          }
          return origSync(route, params, options)
        }
      }
    )
    fake.setSessions([makeTestLspSession('vtsls', ['typescript'], { hoverProvider: true })])
    const registry = new MonacoLspCapabilityRegistry({
      monaco: harness.monaco,
      client: wrappedClient
    })
    const arbiter = new LspDocumentSyncArbiter(registry)

    const editorModel = createFakeMonacoModel(
      'vscode-remote://a1b2c3d4e5f60718/repo/src/calc.ts',
      'typescript',
      'export const draft: number = "bad";\n',
      3
    )
    const diffModel = createFakeMonacoModel(
      'diff://section-modified:wt-1:unstaged:~-:local/repo/src/calc.ts',
      'typescript',
      'export const disk = 1;\n',
      1
    )
    harness.models.set(editorModel.uri.toString(), editorModel)
    harness.models.set(diffModel.uri.toString(), diffModel)

    const context = tsContext('/repo/src/calc.ts')

    const primaryAttach = arbiter.attachModeAModel({ model: editorModel, context, role: 'primary' })
    const secondaryAttach = arbiter.attachModeAModel({
      model: diffModel,
      context,
      role: 'secondary'
    })

    // Secondary attach with disk text must NOT overwrite the primary unsaved draft on the server!
    expect(fake.syncedCalls).toHaveLength(1)
    expect(fake.syncedCalls[0]).toMatchObject({
      syncKind: 'open',
      version: 3,
      text: 'export const draft: number = "bad";\n'
    })
    // Replay callback returns lastSyncedText ("draft"), never blindly views[0] if diverged (B3).
    expect(latestGetText?.()).toBe('export const draft: number = "bad";\n')

    fake.emitPush({
      type: 'diagnostics',
      sessionKey: 'local|/repo|vtsls',
      serverId: 'vtsls',
      filePath: '/repo/src/calc.ts',
      documentUri: 'file:///repo/src/calc.ts',
      version: 3,
      diagnostics: [
        {
          range: { start: { line: 0, character: 13 }, end: { line: 0, character: 18 } },
          severity: 1,
          message: 'Type string is not assignable to number'
        }
      ]
    })

    // Only editorModel ("draft" === lastSyncedText) gets markers; out-of-sync diffModel gets none!
    expect(harness.markers.get(editorModel.uri.toString())?.get('lsp:vtsls')).toHaveLength(1)
    expect(harness.markers.get(diffModel.uri.toString())).toBeUndefined()

    // Editing diffModel switches authoritative source via full-text didChange and clears editorModel markers.
    diffModel.emitEdit(
      'export const disk = 2;\n',
      { startLineNumber: 1, startColumn: 21, endLineNumber: 1, endColumn: 22 },
      '2',
      1
    )
    expect(fake.syncedCalls[1]).toMatchObject({
      syncKind: 'change',
      version: 4,
      contentChanges: [{ text: 'export const disk = 2;\n' }]
    })
    expect(harness.markers.get(editorModel.uri.toString())?.get('lsp:vtsls')).toEqual([])
    expect(latestGetText?.()).toBe('export const disk = 2;\n')

    // Detaching diffModel hands authoritative ownership back to surviving primary editorModel.
    secondaryAttach.dispose()
    expect(fake.syncedCalls[2]).toMatchObject({
      syncKind: 'change',
      version: 5,
      contentChanges: [{ text: 'export const draft: number = "bad";\n' }]
    })

    primaryAttach.dispose()
    registry.dispose()
  })

  it('emits full-text didChange before didSave when save text diverges from lastSyncedText (B2)', () => {
    const harness = createFakeMonacoHarness()
    const fake = createFakeLspClient()
    const registry = new MonacoLspCapabilityRegistry({
      monaco: harness.monaco,
      client: fake.client
    })
    const arbiter = new LspDocumentSyncArbiter(registry)

    const editorModel = createFakeMonacoModel(
      'vscode-remote://a1b2c3d4e5f60718/repo/src/save.ts',
      'typescript',
      'abcX',
      1
    )
    const diffModel = createFakeMonacoModel(
      'diff://modified:tab-1:slot-1:~-:local/repo/src/save.ts',
      'typescript',
      'abc',
      1
    )
    harness.models.set(editorModel.uri.toString(), editorModel)
    harness.models.set(diffModel.uri.toString(), diffModel)

    const context = tsContext('/repo/src/save.ts')

    const primaryAttach = arbiter.attachModeAModel({ model: editorModel, context, role: 'primary' })
    const diffAttach = arbiter.attachModeAModel({ model: diffModel, context, role: 'secondary' })

    // Saving "abc" from diffModel while server had "abcX" must publish full-text change BEFORE save!
    diffAttach.notifySave('abc')
    expect(fake.syncedCalls.slice(1)).toEqual([
      {
        worktree: 'id:wt-1',
        filePath: '/repo/src/save.ts',
        languageId: 'typescript',
        documentUri: 'file:///repo/src/save.ts',
        syncKind: 'change',
        version: 2,
        contentChanges: [{ text: 'abc' }]
      },
      {
        worktree: 'id:wt-1',
        filePath: '/repo/src/save.ts',
        languageId: 'typescript',
        documentUri: 'file:///repo/src/save.ts',
        syncKind: 'save',
        version: 2,
        text: 'abc'
      }
    ])

    // Subsequent ranged edit on diffModel ("Yabc") applies cleanly at version 3 against "abc".
    diffModel.emitEdit(
      'Yabc',
      { startLineNumber: 1, startColumn: 1, endLineNumber: 1, endColumn: 1 },
      'Y',
      0
    )
    expect(fake.syncedCalls[3]).toMatchObject({
      syncKind: 'change',
      version: 3,
      contentChanges: [
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
          rangeLength: 0,
          text: 'Y'
        }
      ]
    })

    diffAttach.dispose()
    primaryAttach.dispose()
    registry.dispose()
  })

  it('resolves cross-file navigation and WorkspaceEdits to canonical file:// or primary model, never diff:// (B5)', async () => {
    const harness = createFakeMonacoHarness()
    const fake = createFakeLspClient(async (params) => {
      if (params.method === 'textDocument/definition') {
        return {
          responses: [
            {
              serverId: 'vtsls',
              sessionKey: 'local|/repo|vtsls',
              result: {
                uri: 'file:///repo/src/target.ts',
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } }
              }
            }
          ]
        }
      }
      return { responses: [] }
    })
    fake.setSessions([makeTestLspSession('vtsls', ['typescript'], { definitionProvider: true })])
    const registry = new MonacoLspCapabilityRegistry({
      monaco: harness.monaco,
      client: fake.client
    })
    const arbiter = new LspDocumentSyncArbiter(registry)

    const diffTargetModel = createFakeMonacoModel(
      'diff://section-modified:wt-1:unstaged:~-:local/repo/src/target.ts',
      'typescript',
      'export const value = 1;\n'
    )
    const callerModel = createFakeMonacoModel(
      'vscode-remote://a1b2c3d4e5f60718/repo/src/caller.ts',
      'typescript',
      'import { value } from "./target";\n'
    )
    harness.models.set(diffTargetModel.uri.toString(), diffTargetModel)
    harness.models.set(callerModel.uri.toString(), callerModel)

    const targetAttach = arbiter.attachModeAModel({
      model: diffTargetModel,
      role: 'secondary',
      context: tsContext('/repo/src/target.ts')
    })
    const callerAttach = arbiter.attachModeAModel({
      model: callerModel,
      role: 'primary',
      context: tsContext('/repo/src/caller.ts')
    })

    const defProvider = harness.getActiveProvider<Monaco.languages.DefinitionProvider>(
      'definition',
      'typescript'
    )!
    // Cross-file definition from caller.ts must resolve to canonical file://, NOT diff://section-modified!
    const crossDefs = await defProvider.provideDefinition(
      callerModel,
      new Position(1, 10),
      createFakeCancellationToken().token
    )
    const crossList = Array.isArray(crossDefs) ? crossDefs : crossDefs ? [crossDefs] : []
    expect(crossList[0]?.uri.toString()).toBe('file:///repo/src/target.ts')

    // Same-file definition initiated inside diffTargetModel resolves to diffTargetModel itself.
    const selfDefs = await defProvider.provideDefinition(
      diffTargetModel,
      new Position(1, 14),
      createFakeCancellationToken().token
    )
    const selfList = Array.isArray(selfDefs) ? selfDefs : selfDefs ? [selfDefs] : []
    expect(selfList[0]?.uri.toString()).toBe(diffTargetModel.uri.toString())

    callerAttach.dispose()
    targetAttach.dispose()
    registry.dispose()
  })
})
