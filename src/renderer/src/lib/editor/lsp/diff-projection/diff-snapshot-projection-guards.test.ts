import type * as Monaco from 'monaco-editor'
import { Position } from 'monaco-editor/esm/vs/editor/common/core/position.js'
import { describe, expect, it } from 'vitest'
import { encodeShadowSiblingUri } from '../../../../../../shared/lsp/uri-mapping/lsp-document-uri-codec'
import type { LspWorkspaceEdit } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { LOCAL_LSP_HOST_ROUTE } from '../../../../runtime/lsp/lsp-runtime-client'
import { LspDocumentSyncArbiter } from '../document-sync/lsp-document-sync-arbiter'
import {
  createFakeCancellationToken,
  createFakeLspClient,
  createFakeMonacoHarness,
  createFakeMonacoModel,
  makeTestLspSession
} from '../monaco-bridge/monaco-lsp-bridge-test-harness'
import { MonacoLspCapabilityRegistry } from '../monaco-bridge/monaco-lsp-capability-registry'
import { DiffHunkPositionMapper } from './diff-hunk-position-mapper'
import { attachDiffSnapshotModelToLsp } from './diff-snapshot-shadow-document'

const r = (sl: number, sc: number, el: number, ec: number) => ({
  start: { line: sl, character: sc },
  end: { line: el, character: ec }
})

const scopeCtx = (filePath: string, languageId = 'typescript') => ({
  route: LOCAL_LSP_HOST_ROUTE,
  worktree: 'id:wt-1',
  filePath,
  languageId,
  documentUri: `file://${filePath}`
})

const okResp = (serverId: string, result: unknown) => ({
  responses: [{ serverId, sessionKey: `local|/repo|${serverId}`, result }]
})

describe('Mode B shadow isolation, disabled strategy, and hunk-mapped rename guards', () => {
  it('strips .__orca_lsp_rev_* shadow URIs from cross-file navigation, WorkspaceEdits, and duplicate-decl diagnostics (B7)', async () => {
    const harness = createFakeMonacoHarness()
    const shadow = encodeShadowSiblingUri({
      filePath: '/repo/src/pricing.ts',
      revisionKey: 'rev1'
    })
    const appliedEdits: LspWorkspaceEdit[] = []

    const fake = createFakeLspClient(async (params) => {
      if (params.method === 'textDocument/definition') {
        return okResp('vtsls', [
          { uri: shadow.shadowUri, range: r(0, 0, 0, 5) },
          { uri: 'file:///repo/src/pricing.ts', range: r(2, 0, 2, 10) }
        ])
      }
      if (params.method === 'textDocument/rename') {
        return okResp('vtsls', {
          documentChanges: [
            {
              textDocument: { uri: shadow.shadowUri, version: 1 },
              edits: [{ range: r(0, 0, 0, 5), newText: 'nextName' }]
            },
            { kind: 'create', uri: shadow.shadowUri },
            {
              textDocument: { uri: 'file:///repo/src/pricing.ts', version: 1 },
              edits: [{ range: r(0, 0, 0, 5), newText: 'nextName' }]
            }
          ]
        })
      }
      return { responses: [] }
    })

    fake.setSessions([
      makeTestLspSession('vtsls', ['typescript'], {
        definitionProvider: true,
        renameProvider: true
      })
    ])

    const registry = new MonacoLspCapabilityRegistry({
      monaco: harness.monaco,
      client: fake.client,
      workspaceEditApplier: async ({ edit }) => {
        appliedEdits.push(edit)
        return true
      }
    })

    const liveModel = createFakeMonacoModel(
      'vscode-remote://a1b2c3d4e5f60718/repo/src/consumer.ts',
      'typescript',
      'import { Quote } from "./pricing";\n'
    )
    harness.models.set(liveModel.uri.toString(), liveModel)
    registry.registerModelContext(liveModel.uri.toString(), scopeCtx('/repo/src/consumer.ts'))
    fake.confirmDocument('/repo/src/consumer.ts', 'typescript')

    // Cross-file definition from liveModel strips shadow.shadowUri cleanly.
    const defProvider = harness.getActiveProvider<Monaco.languages.DefinitionProvider>(
      'definition',
      'typescript'
    )!
    const defs = await defProvider.provideDefinition(
      liveModel,
      new Position(1, 11),
      createFakeCancellationToken().token
    )
    const defList = Array.isArray(defs) ? defs : defs ? [defs] : []
    expect(defList.map((item) => item.uri.toString())).toEqual(['file:///repo/src/pricing.ts'])

    // Cross-file rename strips shadow documentChanges before invoking bulk applier.
    const renameProvider = harness.getActiveProvider<Monaco.languages.RenameProvider>(
      'rename',
      'typescript'
    )!
    const workspaceEdit = await renameProvider.provideRenameEdits(
      liveModel,
      new Position(1, 11),
      'nextName',
      createFakeCancellationToken().token
    )
    const customEdit = workspaceEdit?.edits[0]
    if (customEdit && 'redo' in customEdit) {
      await customEdit.redo()
    }
    expect(appliedEdits).toEqual([
      {
        documentChanges: [
          {
            textDocument: { uri: 'file:///repo/src/pricing.ts', version: 1 },
            edits: [{ range: r(0, 0, 0, 5), newText: 'nextName' }]
          }
        ]
      }
    ])

    // Duplicate-declaration diagnostic whose relatedInformation points solely to shadow URI is suppressed.
    fake.emitPush({
      type: 'diagnostics',
      sessionKey: 'local|/repo|vtsls',
      serverId: 'vtsls',
      filePath: '/repo/src/consumer.ts',
      documentUri: 'file:///repo/src/consumer.ts',
      version: 1,
      diagnostics: [
        {
          range: r(0, 9, 0, 14),
          severity: 1,
          message: 'Duplicate identifier Quote',
          relatedInformation: [
            {
              location: { uri: shadow.shadowUri, range: r(0, 0, 0, 5) },
              message: 'Quote was also declared here.'
            }
          ]
        }
      ]
    })
    expect(harness.markers.get(liveModel.uri.toString())?.get('lsp:vtsls')).toEqual([])

    registry.dispose()
  })

  it('blocks disabled strategy (B8) and gates hunk-mapped renames on isLiveTargetSynced', async () => {
    const harness = createFakeMonacoHarness()
    const fake = createFakeLspClient(async (params) =>
      params.method === 'textDocument/definition'
        ? okResp('rust-analyzer', { uri: 'file:///repo/src/new_name.rs', range: r(0, 0, 0, 6) })
        : { responses: [] }
    )

    fake.setSessions([
      {
        ...makeTestLspSession('custom-lsp', ['python'], {
          hoverProvider: true,
          semanticTokensProvider: {
            legend: { tokenTypes: ['variable'], tokenModifiers: [] },
            full: true
          }
        }),
        diffSnapshotStrategy: 'disabled'
      },
      {
        ...makeTestLspSession('rust-analyzer', ['rust'], { definitionProvider: true }),
        diffSnapshotStrategy: 'hunk-mapped'
      }
    ])

    const registry = new MonacoLspCapabilityRegistry({
      monaco: harness.monaco,
      client: fake.client
    })
    const arbiter = new LspDocumentSyncArbiter(registry)

    // B8: disabled strategy dispatches zero syncDocument and zero request calls!
    const pyModel = createFakeMonacoModel(
      'diff://original:tab-py:orig:~-:local/repo/src/mod.py',
      'python',
      'value = 1\n'
    )
    harness.models.set(pyModel.uri.toString(), pyModel)
    const pyAttach = attachDiffSnapshotModelToLsp({
      model: pyModel,
      baseContext: scopeCtx('/repo/src/mod.py', 'python'),
      snapshotIdentity: 'py-orig',
      registry
    })

    const pyHover = harness.getActiveProvider<Monaco.languages.HoverProvider>('hover', 'python')!
    const pySemantic = harness.getActiveProvider<Monaco.languages.DocumentSemanticTokensProvider>(
      'semanticTokensFull',
      'python'
    )!
    expect(
      await pyHover.provideHover(pyModel, new Position(1, 2), createFakeCancellationToken().token)
    ).toBeNull()
    expect(
      await pySemantic.provideDocumentSemanticTokens(
        pyModel,
        null,
        createFakeCancellationToken().token
      )
    ).toBeNull()
    expect(fake.syncedCalls).toHaveLength(0)
    expect(fake.requestCalls).toHaveLength(0)

    // Round 3 Major + Medium #2: hunk-mapped original side is blocked while primary editor draft
    // diverges from Diff modified model, and succeeds against new_name.rs once synced!
    const rsNewCtx = scopeCtx('/repo/src/new_name.rs', 'rust')
    const rsDraftEditor = createFakeMonacoModel(
      'vscode-remote://a1b2c3d4e5f60718/repo/src/new_name.rs',
      'rust',
      '// unsaved draft lines\n\npub fn helper() {}\n'
    )
    const rsDiffModified = createFakeMonacoModel(
      'diff://modified:tab-rs:mod:~-:local/repo/src/new_name.rs',
      'rust',
      'pub fn helper() {}\n'
    )
    const rsOriginal = createFakeMonacoModel(
      'diff://original:tab-rs:orig:~-:local/repo/src/old_name.rs',
      'rust',
      'pub fn helper() {}\n'
    )
    harness.models.set(rsDraftEditor.uri.toString(), rsDraftEditor)
    harness.models.set(rsDiffModified.uri.toString(), rsDiffModified)
    harness.models.set(rsOriginal.uri.toString(), rsOriginal)

    const draftAttach = arbiter.attachModeAModel({
      model: rsDraftEditor,
      context: rsNewCtx,
      role: 'primary'
    })
    const diffModAttach = arbiter.attachModeAModel({
      model: rsDiffModified,
      context: rsNewCtx,
      role: 'secondary'
    })
    const rsOrigAttach = attachDiffSnapshotModelToLsp({
      model: rsOriginal,
      baseContext: scopeCtx('/repo/src/old_name.rs', 'rust'),
      liveWorkspaceContext: rsNewCtx,
      isLiveTargetSynced: () =>
        arbiter.isModelSynced(rsNewCtx.route, rsNewCtx.documentUri, rsDiffModified),
      snapshotIdentity: 'rs-orig',
      hunkMapper: new DiffHunkPositionMapper({ getLineChanges: () => [] }),
      registry
    })

    const rsDef = harness.getActiveProvider<Monaco.languages.DefinitionProvider>(
      'definition',
      'rust'
    )!
    expect(arbiter.isModelSynced(rsNewCtx.route, rsNewCtx.documentUri, rsDiffModified)).toBe(false)
    expect(
      await rsDef.provideDefinition(
        rsOriginal,
        new Position(1, 8),
        createFakeCancellationToken().token
      )
    ).toBeNull()
    expect(fake.requestCalls).toHaveLength(0)

    // Detaching the diverged draft resyncs the server to rsDiffModified; hunk-mapped now succeeds!
    draftAttach.dispose()
    expect(arbiter.isModelSynced(rsNewCtx.route, rsNewCtx.documentUri, rsDiffModified)).toBe(true)
    const defs = await rsDef.provideDefinition(
      rsOriginal,
      new Position(1, 8),
      createFakeCancellationToken().token
    )
    const defList = Array.isArray(defs) ? defs : defs ? [defs] : []
    expect(fake.requestCalls[0]?.params.documentUri).toBe('file:///repo/src/new_name.rs')
    expect(defList[0]?.uri.toString()).toBe(rsOriginal.uri.toString())

    rsOrigAttach.dispose()
    diffModAttach.dispose()
    pyAttach.dispose()
    registry.dispose()
  })
})
