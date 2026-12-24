import type * as Monaco from 'monaco-editor'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LOCAL_LSP_HOST_ROUTE } from '../../../../runtime/lsp/lsp-runtime-client'
import { createPluginSyntaxEngine } from '../../../monaco-languages/plugin-syntax-engine'
import {
  clearLspSemanticTokensActiveForTesting,
  isLspSemanticTokensActiveForModel,
  LspExternalDefinitionAllowanceCache
} from './lsp-model-context-store'
import { attachMonacoModelToLsp } from './lsp-model-document-sync'
import {
  filePathToLspUri,
  JSON_RPC_METHOD_NOT_FOUND,
  lspPositionToMonaco,
  lspRangeToMonaco,
  lspUriToFilePath,
  monacoPositionToLsp,
  monacoRangeToLsp
} from './lsp-monaco-protocol-codec'
import { MonacoLspCapabilityRegistry } from './monaco-lsp-capability-registry'
import {
  createFakeCancellationToken,
  createFakeLspClient,
  createFakeMonacoHarness,
  createFakeMonacoModel,
  makeFakePosition,
  makeFakeRange,
  makeTestLspSession
} from './monaco-lsp-bridge-test-harness'

const r = (sl: number, sc: number, el: number, ec: number) => ({
  start: { line: sl, character: sc },
  end: { line: el, character: ec }
})

describe('Monaco-LSP capability bridge', () => {
  afterEach(() => {
    clearLspSemanticTokensActiveForTesting()
  })

  it('round-trips UTF-16 positions, ranges, and cross-platform file URIs', () => {
    expect(monacoPositionToLsp({ lineNumber: 4, column: 9 })).toEqual({ line: 3, character: 8 })
    expect(lspPositionToMonaco({ line: 3, character: 8 })).toEqual({ lineNumber: 4, column: 9 })
    expect(
      lspRangeToMonaco(
        monacoRangeToLsp({ startLineNumber: 2, startColumn: 3, endLineNumber: 5, endColumn: 12 })
      )
    ).toEqual({ startLineNumber: 2, startColumn: 3, endLineNumber: 5, endColumn: 12 })

    expect(filePathToLspUri('/repo/src/main.ts')).toBe('file:///repo/src/main.ts')
    expect(lspUriToFilePath('file:///repo/src/main.ts')).toBe('/repo/src/main.ts')
    expect(filePathToLspUri('C:\\Users\\Dev\\app.ts')).toBe('file:///c:/Users/Dev/app.ts')
    expect(lspUriToFilePath('file:///c:/Users/Dev/app.ts')).toBe('C:\\Users\\Dev\\app.ts')
    expect(filePathToLspUri('\\\\wsl.localhost\\Ubuntu\\home\\dev\\main.rs')).toBe(
      'file://wsl.localhost/Ubuntu/home/dev/main.rs'
    )
    expect(lspUriToFilePath('file://wsl.localhost/Ubuntu/home/dev/main.rs')).toBe(
      '\\\\wsl.localhost\\Ubuntu\\home\\dev\\main.rs'
    )
  })

  it('registers providers dynamically from capabilities/dynamicCapabilities and wires refresh events', async () => {
    const harness = createFakeMonacoHarness()
    const fake = createFakeLspClient(async (params) => {
      if (params.method !== 'textDocument/diagnostic') {
        return { responses: [] }
      }
      return {
        responses: [
          {
            serverId: 'zls',
            sessionKey: 'local|/repo|zls',
            result: {
              kind: 'full',
              resultId: 'diag-v1',
              items: [{ range: r(0, 0, 0, 5), severity: 2, message: 'pulled warning' }]
            }
          }
        ]
      }
    })

    const registry = new MonacoLspCapabilityRegistry({
      monaco: harness.monaco,
      client: fake.client
    })
    const model = createFakeMonacoModel(
      'vscode-remote://owner/repo/main.zig',
      'zig',
      'const x = 1;'
    )
    harness.models.set(model.uri.toString(), model)
    const unregister = registry.registerModelContext(model.uri.toString(), {
      route: LOCAL_LSP_HOST_ROUTE,
      worktree: 'id:wt-1',
      filePath: '/repo/main.zig',
      languageId: 'zig',
      documentUri: 'file:///repo/main.zig'
    })

    expect(harness.getActiveProvider('hover', 'zig')).toBeNull()
    fake.setSessions([
      makeTestLspSession('zls', ['zig'], {
        hoverProvider: true,
        inlayHintProvider: { resolveProvider: true },
        diagnosticProvider: { identifier: 'zls' },
        semanticTokensProvider: {
          legend: { tokenTypes: ['function', 'variable'], tokenModifiers: ['readonly'] },
          full: { delta: true },
          range: true
        }
      })
    ])

    fake.confirmDocument('/repo/main.zig', 'zig')
    expect(harness.getActiveProvider('hover', 'zig')).not.toBeNull()
    expect(harness.getActiveProvider('definition', 'zig')).toBeNull()

    fake.emitPush({
      type: 'capabilitiesChanged',
      sessionKey: 'local|/repo|zls',
      serverId: 'zls',
      dynamicCapabilities: { 'textDocument/definition': [true] }
    })
    expect(harness.getActiveProvider('definition', 'zig')).not.toBeNull()

    const inlayRefreshed = vi.fn()
    const semanticRefreshed = vi.fn()
    const codeLensRefreshed = vi.fn()
    harness.getActiveProvider<Monaco.languages.InlayHintsProvider>('inlayHint', 'zig')!
      .onDidChangeInlayHints!(inlayRefreshed)
    harness.getActiveProvider<Monaco.languages.DocumentSemanticTokensProvider>(
      'semanticTokensFull',
      'zig'
    )!.onDidChange!(semanticRefreshed)
    registry.onCodeLensRefresh(codeLensRefreshed)

    for (const target of ['inlayHint', 'semanticTokens', 'codeLens', 'diagnostic'] as const) {
      fake.emitPush({ type: 'refresh', sessionKey: 'local|/repo|zls', serverId: 'zls', target })
    }

    expect(inlayRefreshed).toHaveBeenCalledTimes(1)
    expect(semanticRefreshed).toHaveBeenCalledTimes(1)
    expect(codeLensRefreshed).toHaveBeenCalledTimes(1)
    await vi.waitFor(() => {
      expect(harness.markers.get(model.uri.toString())?.get('lsp:zls')).toHaveLength(1)
    })

    fake.emitPush({
      type: 'sessionStatus',
      session: makeTestLspSession('zls', ['zig'], undefined, 'stopped')
    })
    expect(harness.getActiveProvider('hover', 'zig')).toBeNull()
    expect(harness.markers.get(model.uri.toString())?.get('lsp:zls')).toEqual([])

    unregister()
    registry.dispose()
  })

  it('merges multi-LSP diagnostics, skips -32601, suppresses shadows, and correlates code actions', async () => {
    const harness = createFakeMonacoHarness()
    const capturedEditCalls: { label?: string; uris: string[] }[] = []
    const fake = createFakeLspClient(async (params) => {
      if (params.method === 'textDocument/completion') {
        return {
          responses: [
            {
              serverId: 'basedpyright',
              sessionKey: 'local|/repo|basedpyright',
              result: {
                isIncomplete: false,
                items: [
                  {
                    label: 'print',
                    kind: 3,
                    insertTextFormat: 2,
                    textEdit: {
                      insert: r(0, 0, 0, 3),
                      replace: r(0, 0, 0, 5),
                      newText: 'print(${1:value})'
                    },
                    additionalTextEdits: [{ range: r(0, 0, 0, 0), newText: 'import sys\n' }],
                    detail: 'builtin print'
                  }
                ]
              }
            },
            {
              serverId: 'ruff',
              sessionKey: 'local|/repo|ruff',
              result: null,
              error: { code: JSON_RPC_METHOD_NOT_FOUND, message: 'Method not found' }
            }
          ]
        }
      }
      if (params.method === 'textDocument/codeAction') {
        expect(params.lspParams).toMatchObject({
          context: { diagnostics: [{ data: { ruffFixId: 'F401' } }] }
        })
        return {
          responses: [
            {
              serverId: 'ruff',
              sessionKey: 'local|/repo|ruff',
              result: [
                {
                  title: 'Remove unused import across modules',
                  kind: 'quickfix',
                  isPreferred: true,
                  edit: {
                    changes: {
                      'file:///repo/app.py': [{ range: r(0, 0, 1, 0), newText: '' }],
                      'file:///repo/other.py': [{ range: r(0, 0, 0, 0), newText: '# clean\n' }]
                    }
                  }
                }
              ]
            },
            {
              serverId: 'basedpyright',
              sessionKey: 'local|/repo|basedpyright',
              result: null,
              error: { code: JSON_RPC_METHOD_NOT_FOUND, message: 'Method not found' }
            }
          ]
        }
      }
      return { responses: [] }
    })

    const registry = new MonacoLspCapabilityRegistry({
      monaco: harness.monaco,
      client: fake.client,
      workspaceEditApplier: async ({ edit, label }) => {
        capturedEditCalls.push({ label, uris: Object.keys(edit.changes ?? {}) })
        return true
      }
    })
    const model = createFakeMonacoModel(
      'vscode-remote://owner/repo/app.py',
      'python',
      'import os\nx = 1',
      2
    )
    const shadowModel = createFakeMonacoModel(
      'vscode-remote://owner/repo/.__orca_lsp_rev_base__app.py',
      'python',
      'import os',
      1
    )
    harness.models.set(model.uri.toString(), model)
    harness.models.set(shadowModel.uri.toString(), shadowModel)

    registry.registerModelContext(model.uri.toString(), {
      route: LOCAL_LSP_HOST_ROUTE,
      worktree: 'id:wt-1',
      filePath: '/repo/app.py',
      languageId: 'python',
      documentUri: 'file:///repo/app.py'
    })
    registry.registerModelContext(shadowModel.uri.toString(), {
      route: LOCAL_LSP_HOST_ROUTE,
      worktree: 'id:wt-1',
      filePath: '/repo/.__orca_lsp_rev_base__app.py',
      languageId: 'python',
      documentUri: 'file:///repo/.__orca_lsp_rev_base__app.py',
      isShadowDocument: true
    })

    fake.setSessions([
      makeTestLspSession('basedpyright', ['python'], {
        completionProvider: { triggerCharacters: ['.'], resolveProvider: true }
      }),
      makeTestLspSession('ruff', ['python'], {
        codeActionProvider: { codeActionKinds: ['quickfix', 'source.organizeImports'] }
      })
    ])

    fake.confirmDocument('/repo/app.py', 'python', 2)
    fake.emitPush({
      type: 'diagnostics',
      sessionKey: 'local|/repo|ruff',
      serverId: 'ruff',
      filePath: '/repo/app.py',
      documentUri: 'file:///repo/app.py',
      version: 1,
      diagnostics: [{ range: r(0, 0, 0, 9), message: 'stale' }]
    })
    expect(harness.markers.get(model.uri.toString())?.get('lsp:ruff')).toBeUndefined()

    fake.emitPush({
      type: 'diagnostics',
      sessionKey: 'local|/repo|ruff',
      serverId: 'ruff',
      filePath: '/repo/app.py',
      documentUri: 'file:///repo/app.py',
      version: 2,
      diagnostics: [
        {
          range: r(0, 0, 0, 9),
          severity: 2,
          code: 'F401',
          codeDescription: { href: 'https://docs.astral.sh/ruff/rules/unused-import/' },
          source: 'ruff',
          tags: [1],
          message: '`os` imported but unused',
          data: { ruffFixId: 'F401' }
        }
      ]
    })
    fake.emitPush({
      type: 'diagnostics',
      sessionKey: 'local|/repo|basedpyright',
      serverId: 'basedpyright',
      filePath: '/repo/app.py',
      documentUri: 'file:///repo/app.py',
      version: 2,
      diagnostics: [
        { range: r(1, 0, 1, 5), severity: 1, source: 'basedpyright', message: 'Type error' }
      ]
    })
    fake.emitPush({
      type: 'diagnostics',
      sessionKey: 'local|/repo|ruff',
      serverId: 'ruff',
      filePath: '/repo/.__orca_lsp_rev_base__app.py',
      documentUri: 'file:///repo/.__orca_lsp_rev_base__app.py',
      diagnostics: [{ range: r(0, 0, 0, 9), message: 'shadow' }],
      isShadowDocument: true
    })

    const ruffMarkers = harness.markers.get(model.uri.toString())?.get('lsp:ruff') ?? []
    expect(ruffMarkers).toHaveLength(1)
    expect(ruffMarkers[0]?.tags).toEqual([1])
    expect(ruffMarkers[0]?.code).toEqual({
      value: 'F401',
      target: expect.objectContaining({ path: 'https://docs.astral.sh/ruff/rules/unused-import/' })
    })
    expect(harness.markers.get(model.uri.toString())?.get('lsp:basedpyright')).toHaveLength(1)
    expect(harness.markers.get(shadowModel.uri.toString())).toBeUndefined()

    const token = createFakeCancellationToken().token
    const list = await harness
      .getActiveProvider<Monaco.languages.CompletionItemProvider>('completion', 'python')!
      .provideCompletionItems(
        model,
        makeFakePosition(1, 4),
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal CompletionContext for unit test
        { triggerKind: 0 } as Monaco.languages.CompletionContext,
        token
      )
    expect(list?.suggestions[0]?.kind).toBe(1)
    expect(list?.suggestions[0]?.insertText).toBe('print(${1:value})')
    expect(list?.suggestions[0]?.insertTextRules).toBe(4)
    expect(list?.suggestions[0]?.additionalTextEdits).toHaveLength(1)

    const actionList = await harness
      .getActiveProvider<Monaco.languages.CodeActionProvider>('codeAction', 'python')!
      .provideCodeActions(
        model,
        makeFakeRange(1, 1, 1, 10),
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: 1 is Monaco CodeActionTriggerType.Invoke
        { markers: ruffMarkers, trigger: 1 as Monaco.languages.CodeActionTriggerType },
        token
      )
    const firstEdit = actionList?.actions[0]?.edit?.edits[0]
    if (firstEdit && 'redo' in firstEdit) {
      await firstEdit.redo()
    }
    expect(capturedEditCalls).toEqual([
      {
        label: 'Remove unused import across modules',
        uris: ['file:///repo/app.py', 'file:///repo/other.py']
      }
    ])
    registry.dispose()
  })

  it('rejects a late definition grant after only the requesting view detaches from a live lease', async () => {
    const harness = createFakeMonacoHarness()
    const allowanceCache = new LspExternalDefinitionAllowanceCache(() => 1_000)
    let start!: () => void
    let finish!: () => void
    const started = new Promise<void>((resolve) => {
      start = resolve
    })
    const pending = new Promise<void>((resolve) => {
      finish = resolve
    })
    const fake = createFakeLspClient(async () => {
      start()
      await pending
      return {
        responses: [
          {
            serverId: 'vtsls',
            sessionKey: 'local|/repo|vtsls',
            result: [{ uri: 'file:///external/lib.ts', range: r(0, 0, 0, 3) }],
            externalDefinitions: [
              {
                token: 'expired-view',
                executionHostId: 'local',
                filePath: '/external/lib.ts',
                serverId: 'vtsls',
                expiresAt: 60_000
              }
            ]
          }
        ]
      }
    })
    fake.setSessions([makeTestLspSession('vtsls', ['typescript'], { definitionProvider: true })])
    const registry = new MonacoLspCapabilityRegistry({
      monaco: harness.monaco,
      client: fake.client,
      allowanceCache
    })
    const context = {
      route: LOCAL_LSP_HOST_ROUTE,
      worktree: 'id:wt-1',
      filePath: '/repo/app.ts',
      languageId: 'typescript',
      documentUri: 'file:///repo/app.ts'
    }
    const model = createFakeMonacoModel(context.documentUri, 'typescript', 'foo()')
    const sibling = createFakeMonacoModel('diff://modified/repo/app.ts', 'typescript', 'foo()')
    harness.models.set(model.uri.toString(), model)
    harness.models.set(sibling.uri.toString(), sibling)
    const source = attachMonacoModelToLsp({ model, context, registry })
    const survivor = attachMonacoModelToLsp({ model: sibling, context, registry })
    const provider = harness.getActiveProvider<Monaco.languages.DefinitionProvider>(
      'definition',
      'typescript'
    )!
    const result = provider.provideDefinition(
      model,
      makeFakePosition(1, 1),
      createFakeCancellationToken().token
    )
    await started
    source.dispose()
    finish()
    expect(await result).toBeNull()
    expect(allowanceCache.getAllAllowances()).toEqual([])
    expect(fake.client.getTrackedOpenDocuments(LOCAL_LSP_HOST_ROUTE)).toHaveLength(1)
    survivor.dispose()
    registry.dispose()
  })

  it('captures external definition allowances, converts inlay hints/navigation, and yields plugin syntax', async () => {
    const harness = createFakeMonacoHarness()
    const allowanceCache = new LspExternalDefinitionAllowanceCache(() => 1_000)
    const fake = createFakeLspClient(async (params) => {
      if (params.method === 'textDocument/definition') {
        return {
          responses: [
            {
              serverId: 'vtsls',
              sessionKey: 'local|/repo|vtsls',
              result: [
                {
                  originSelectionRange: r(0, 6, 0, 12),
                  targetUri: 'file:///repo/node_modules/pkg/index.d.ts',
                  targetRange: r(2, 0, 2, 20),
                  targetSelectionRange: r(2, 7, 2, 13)
                }
              ],
              externalDefinitions: [
                {
                  token: 'allow-1',
                  executionHostId: 'local',
                  filePath: '/repo/node_modules/pkg/index.d.ts',
                  serverId: 'vtsls',
                  expiresAt: 60_000
                }
              ]
            }
          ]
        }
      }
      if (params.method === 'textDocument/inlayHint') {
        return {
          responses: [
            {
              serverId: 'vtsls',
              sessionKey: 'local|/repo|vtsls',
              result: [
                {
                  position: { line: 0, character: 14 },
                  kind: 1,
                  paddingLeft: true,
                  label: [
                    {
                      value: ': User',
                      location: { uri: 'file:///repo/types.ts', range: r(0, 0, 0, 10) }
                    }
                  ]
                }
              ]
            }
          ]
        }
      }
      if (params.method === 'textDocument/semanticTokens/full') {
        return {
          responses: [
            {
              serverId: 'vtsls',
              sessionKey: 'local|/repo|vtsls',
              result: { resultId: 'sem-1', data: [0, 6, 5, 0, 0] }
            }
          ]
        }
      }
      return { responses: [] }
    })

    const registry = new MonacoLspCapabilityRegistry({
      monaco: harness.monaco,
      client: fake.client,
      allowanceCache
    })
    const model = createFakeMonacoModel(
      'vscode-remote://owner/repo/index.ts',
      'orca-plugin-syntax-0',
      'const greet = 1'
    )
    harness.models.set(model.uri.toString(), model)
    const pluginEngine = createPluginSyntaxEngine({
      monaco: harness.monaco,
      languageId: 'orca-plugin-syntax-0',
      load: async () => null,
      createWorker: () => ({
        postMessage: () => {},
        terminate: () => {},
        onmessage: null,
        onerror: null
      }),
      onFailure: () => {}
    })

    const attachment = attachMonacoModelToLsp({
      model,
      registry,
      context: {
        route: LOCAL_LSP_HOST_ROUTE,
        worktree: 'id:wt-1',
        filePath: '/repo/index.ts',
        languageId: 'typescript',
        documentUri: 'file:///repo/index.ts'
      }
    })
    expect(registry.resolveModelLspContext(model)?.isModelContentSynced?.()).toBe(false)
    fake.emitPush({
      type: 'sessionStatus',
      session: makeTestLspSession('vtsls', ['typescript'], {
        definitionProvider: true,
        inlayHintProvider: true,
        semanticTokensProvider: {
          legend: { tokenTypes: ['function'], tokenModifiers: [] },
          full: true
        }
      })
    })
    expect(registry.resolveModelLspContext(model)?.isModelContentSynced?.()).toBe(false)

    const tokenSource = createFakeCancellationToken()
    const rawDefLinks = await harness
      .getActiveProvider<Monaco.languages.DefinitionProvider>('definition', 'orca-plugin-syntax-0')!
      .provideDefinition(model, makeFakePosition(1, 7), tokenSource.token)
    expect(registry.resolveModelLspContext(model)?.isModelContentSynced?.()).toBe(true)
    const defLinks = Array.isArray(rawDefLinks) ? rawDefLinks : []
    const firstDef = defLinks[0]
    expect(
      firstDef && 'targetSelectionRange' in firstDef ? firstDef.targetSelectionRange : undefined
    ).toEqual({
      startLineNumber: 3,
      startColumn: 8,
      endLineNumber: 3,
      endColumn: 14
    })
    expect(allowanceCache.getAllowance('local', '/repo/node_modules/pkg/index.d.ts')?.token).toBe(
      'allow-1'
    )
    expect(fake.requestCalls[0]?.options?.token).toBe(tokenSource.token)

    const inlayResult = await harness
      .getActiveProvider<Monaco.languages.InlayHintsProvider>('inlayHint', 'orca-plugin-syntax-0')!
      .provideInlayHints(model, makeFakeRange(1, 1, 1, 16), tokenSource.token)
    const rawLabel = inlayResult?.hints[0]?.label
    const parts = Array.isArray(rawLabel) ? rawLabel : []
    expect(parts[0]?.label).toBe(': User')
    expect(parts[0]?.location?.uri.toString()).toBe('file:///repo/types.ts')

    const tokens = await harness
      .getActiveProvider<Monaco.languages.DocumentSemanticTokensProvider>(
        'semanticTokensFull',
        'orca-plugin-syntax-0'
      )!
      .provideDocumentSemanticTokens(model, null, tokenSource.token)
    expect(tokens && 'data' in tokens ? tokens.data : undefined).toEqual(
      new Uint32Array([0, 6, 5, 0, 0])
    )
    expect(isLspSemanticTokensActiveForModel(model.uri.toString())).toBe(true)

    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: first registered semanticTokensFull entry in this test is pluginEngine's provider
    const pluginProvider = (harness.providers.get('semanticTokensFull') ?? [])[0]
      ?.provider as Monaco.languages.DocumentSemanticTokensProvider
    expect(
      await pluginProvider.provideDocumentSemanticTokens(model, null, tokenSource.token)
    ).toBeNull()

    model.emitEdit(
      'const greet = 42',
      { startLineNumber: 1, startColumn: 15, endLineNumber: 1, endColumn: 16 },
      '42',
      1
    )
    attachment.notifySave('const greet = 42')
    attachment.dispose()

    expect(fake.syncedCalls.map((call) => call.syncKind)).toEqual([
      'open',
      'change',
      'save',
      'close'
    ])
    expect(fake.syncedCalls[1]?.contentChanges).toEqual([
      { range: r(0, 14, 0, 15), rangeLength: 1, text: '42' }
    ])
    expect(isLspSemanticTokensActiveForModel(model.uri.toString())).toBe(false)
    pluginEngine.dispose()
    registry.dispose()
  })

  it('supports signature help, hover, symbols, rename, formatting, delta tokens, resolve, and custom resolvers', async () => {
    const harness = createFakeMonacoHarness()
    const raResp = (result: unknown) => ({
      responses: [{ serverId: 'ra', sessionKey: 'local|/repo|ra', result }]
    })
    const fake = createFakeLspClient(async (params) => {
      switch (params.method) {
        case 'textDocument/signatureHelp':
          return raResp({
            activeSignature: 0,
            activeParameter: 1,
            signatures: [
              {
                label: 'fn add(a: i32, b: i32) -> i32',
                parameters: [{ label: [7, 13] }, { label: [15, 21] }]
              }
            ]
          })
        case 'textDocument/hover':
          return raResp({
            contents: { kind: 'markdown', value: '```rust\nfn add(a: i32, b: i32)\n```' },
            range: r(0, 3, 0, 6)
          })
        case 'textDocument/documentSymbol':
          return raResp([
            {
              name: 'add',
              kind: 12,
              range: r(0, 0, 2, 1),
              selectionRange: r(0, 3, 0, 6),
              children: [
                { name: 'sum', kind: 13, range: r(1, 2, 1, 10), selectionRange: r(1, 6, 1, 9) }
              ]
            }
          ])
        case 'textDocument/prepareRename':
          return raResp({ range: r(0, 3, 0, 6), placeholder: 'add' })
        case 'textDocument/rename':
          return raResp({
            changes: { 'file:///repo/lib.rs': [{ range: r(0, 3, 0, 6), newText: 'sum_i32' }] }
          })
        case 'textDocument/formatting':
          return raResp([{ range: r(0, 0, 0, 2), newText: 'fn' }])
        case 'textDocument/semanticTokens/full':
          return raResp({ resultId: 'sem-1', data: [0, 3, 3, 0, 0] })
        case 'textDocument/semanticTokens/full/delta':
          return raResp({
            resultId: 'sem-2',
            edits: [{ start: 0, deleteCount: 5, data: [0, 3, 3, 0, 0] }]
          })
        case 'textDocument/inlayHint':
          return raResp([{ position: { line: 0, character: 10 }, label: ': i32', kind: 1 }])
        case 'inlayHint/resolve':
          return raResp({ tooltip: { kind: 'markdown', value: 'Resolved type `i32`' } })
        default:
          return { responses: [] }
      }
    })

    const registry = new MonacoLspCapabilityRegistry({
      monaco: harness.monaco,
      client: fake.client
    })
    const model = createFakeMonacoModel(
      'vscode-remote://diff-h2/repo/lib.rs',
      'rust',
      'fn add(a: i32, b: i32) {}'
    )
    harness.models.set(model.uri.toString(), model)
    const unregisterResolver = registry.registerModelContextResolver((candidate) =>
      candidate === model
        ? {
            route: LOCAL_LSP_HOST_ROUTE,
            worktree: 'id:wt-1',
            filePath: '/repo/lib.rs',
            languageId: 'rust',
            documentUri: 'file:///repo/lib.rs',
            mapPositionToLsp: (pos) => ({
              line: pos.lineNumber - 1 + 10,
              character: pos.column - 1
            })
          }
        : null
    )

    fake.setSessions([
      makeTestLspSession('ra', ['rust'], {
        hoverProvider: true,
        signatureHelpProvider: { triggerCharacters: ['('], retriggerCharacters: [','] },
        documentSymbolProvider: true,
        renameProvider: { prepareProvider: true },
        documentFormattingProvider: true,
        inlayHintProvider: { resolveProvider: true },
        semanticTokensProvider: {
          legend: { tokenTypes: ['function'], tokenModifiers: [] },
          full: { delta: true }
        }
      })
    ])

    fake.confirmDocument('/repo/lib.rs', 'rust')
    const token = createFakeCancellationToken().token
    const sig = await harness
      .getActiveProvider<Monaco.languages.SignatureHelpProvider>('signatureHelp', 'rust')!
      .provideSignatureHelp(
        model,
        makeFakePosition(1, 8),
        token,
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: minimal SignatureHelpContext for unit test
        {
          triggerKind: 2,
          triggerCharacter: '(',
          isRetrigger: false
        } as Monaco.languages.SignatureHelpContext
      )
    expect(sig?.value.activeParameter).toBe(1)
    expect(sig?.value.signatures[0]?.parameters[1]?.label).toEqual([15, 21])
    expect(fake.requestCalls[0]?.params.lspParams).toMatchObject({ position: { line: 10 } })

    const hover = await harness
      .getActiveProvider<Monaco.languages.HoverProvider>('hover', 'rust')!
      .provideHover(model, makeFakePosition(1, 4), token)
    expect(hover?.contents[0]?.value).toContain('fn add')

    const symbols = await harness
      .getActiveProvider<Monaco.languages.DocumentSymbolProvider>('documentSymbol', 'rust')!
      .provideDocumentSymbols(model, token)
    expect(symbols?.[0]?.children?.[0]?.name).toBe('sum')

    const renameProvider = harness.getActiveProvider<Monaco.languages.RenameProvider>(
      'rename',
      'rust'
    )!
    expect(
      (await renameProvider.resolveRenameLocation!(model, makeFakePosition(1, 4), token))?.text
    ).toBe('add')
    expect(
      (await renameProvider.provideRenameEdits(model, makeFakePosition(1, 4), 'sum_i32', token))
        ?.edits
    ).toHaveLength(1)

    const fmtEdits = await harness
      .getActiveProvider<Monaco.languages.DocumentFormattingEditProvider>('formatting', 'rust')!
      .provideDocumentFormattingEdits(model, { tabSize: 4, insertSpaces: true }, token)
    expect(fmtEdits?.[0]?.text).toBe('fn')

    const semantic = harness.getActiveProvider<Monaco.languages.DocumentSemanticTokensProvider>(
      'semanticTokensFull',
      'rust'
    )!
    await semantic.provideDocumentSemanticTokens(model, null, token)
    const delta = await semantic.provideDocumentSemanticTokens(model, 'sem-1', token)
    expect(delta?.resultId).toBe('sem-2')
    expect(delta && 'edits' in delta ? delta.edits[0]?.data : undefined).toEqual(
      new Uint32Array([0, 3, 3, 0, 0])
    )

    const inlayProvider = harness.getActiveProvider<Monaco.languages.InlayHintsProvider>(
      'inlayHint',
      'rust'
    )!
    const hints = await inlayProvider.provideInlayHints(model, makeFakeRange(1, 1, 1, 20), token)
    const resolvedHint = await inlayProvider.resolveInlayHint!(hints!.hints[0], token)
    const resolvedTooltip = resolvedHint?.tooltip
    expect(
      typeof resolvedTooltip === 'object' && resolvedTooltip !== null
        ? resolvedTooltip.value
        : resolvedTooltip
    ).toContain('i32')

    unregisterResolver()
    registry.dispose()
  })
})
