import type * as Monaco from 'monaco-editor'
import { Position } from 'monaco-editor/esm/vs/editor/common/core/position.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { hostRouteKey, LOCAL_LSP_HOST_ROUTE } from '../../../../runtime/lsp/lsp-runtime-client'
import { matchesLspSessionScope } from '../../../../runtime/lsp/lsp-session-scope-matcher'
import { isPlainRecord } from '../monaco-bridge/lsp-monaco-protocol-codec'
import {
  createFakeCancellationToken,
  createFakeLspClient,
  createFakeMonacoHarness,
  createFakeMonacoModel,
  makeTestLspSession
} from '../monaco-bridge/monaco-lsp-bridge-test-harness'
import { MonacoLspCapabilityRegistry } from '../monaco-bridge/monaco-lsp-capability-registry'
import { DiffHunkPositionMapper } from './diff-hunk-position-mapper'
import {
  attachDiffSnapshotModelToLsp,
  SHADOW_DOCUMENT_IDLE_TTL_MS
} from './diff-snapshot-shadow-document'

describe('attachDiffSnapshotModelToLsp (Mode B)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('opens shadow sibling lazily on hover, suppresses diagnostics, filters self-refs, remaps jumps, and closes on 30s TTL', async () => {
    vi.useFakeTimers()
    const harness = createFakeMonacoHarness()
    let lastRequestedShadowUri = ''
    const fake = createFakeLspClient(async (params) => {
      lastRequestedShadowUri = params.documentUri ?? ''
      if (params.method === 'textDocument/hover') {
        return {
          responses: [
            {
              serverId: 'vtsls',
              sessionKey: 'local|/repo|vtsls',
              result: {
                contents: { kind: 'markdown', value: '```ts\nconst legacyRate: number\n```' },
                range: { start: { line: 0, character: 6 }, end: { line: 0, character: 16 } }
              }
            }
          ]
        }
      }
      if (params.method === 'textDocument/definition') {
        return {
          responses: [
            {
              serverId: 'vtsls',
              sessionKey: 'local|/repo|vtsls',
              result: {
                uri: lastRequestedShadowUri,
                range: { start: { line: 0, character: 6 }, end: { line: 0, character: 16 } }
              }
            }
          ]
        }
      }
      if (params.method === 'textDocument/references') {
        return {
          responses: [
            {
              serverId: 'vtsls',
              sessionKey: 'local|/repo|vtsls',
              result: [
                {
                  uri: lastRequestedShadowUri,
                  range: { start: { line: 0, character: 6 }, end: { line: 0, character: 16 } }
                },
                {
                  uri: 'file:///repo/src/consumer.ts',
                  range: { start: { line: 4, character: 2 }, end: { line: 4, character: 12 } }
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
              result: {
                resultId: 'sem-1',
                data: [0, 6, 10, 0, 0]
              }
            }
          ]
        }
      }
      return { responses: [] }
    })

    fake.setSessions([
      {
        ...makeTestLspSession('vtsls', ['typescript'], {
          hoverProvider: true,
          definitionProvider: true,
          referencesProvider: true,
          semanticTokensProvider: {
            legend: { tokenTypes: ['variable'], tokenModifiers: [] },
            full: true
          }
        }),
        diffSnapshotStrategy: 'shadow-sibling'
      }
    ])

    const registry = new MonacoLspCapabilityRegistry({
      monaco: harness.monaco,
      client: fake.client
    })
    const originalModel = createFakeMonacoModel(
      'diff://original:tab-1:orig-v1:~-:local/repo/src/pricing.ts',
      'typescript',
      'const legacyRate = 0.05;\n'
    )
    harness.models.set(originalModel.uri.toString(), originalModel)

    const attachment = attachDiffSnapshotModelToLsp({
      model: originalModel,
      baseContext: {
        route: LOCAL_LSP_HOST_ROUTE,
        worktree: 'id:wt-1',
        filePath: '/repo/src/pricing.ts',
        languageId: 'typescript',
        documentUri: 'file:///repo/src/pricing.ts'
      },
      snapshotIdentity: 'head-sha-1',
      allowSemanticTokens: false,
      registry
    })

    expect(fake.syncedCalls).toHaveLength(0)
    const semanticProvider =
      harness.getActiveProvider<Monaco.languages.DocumentSemanticTokensProvider>(
        'semanticTokensFull',
        'typescript'
      )!
    // Offscreen / viewport-gated snapshot does not open shadow doc for semantic tokens.
    expect(
      await semanticProvider.provideDocumentSemanticTokens(
        originalModel,
        null,
        createFakeCancellationToken().token
      )
    ).toBeNull()
    expect(fake.syncedCalls).toHaveLength(0)
    expect(attachment.isShadowOpen()).toBe(false)

    const hoverProvider = harness.getActiveProvider<Monaco.languages.HoverProvider>(
      'hover',
      'typescript'
    )!
    const hover = await hoverProvider.provideHover(
      originalModel,
      new Position(1, 8),
      createFakeCancellationToken().token
    )
    expect(hover?.contents[0]?.value).toContain('legacyRate: number')
    expect(fake.syncedCalls).toHaveLength(1)
    expect(fake.syncedCalls[0]).toMatchObject({
      syncKind: 'open',
      isShadowDocument: true,
      text: 'const legacyRate = 0.05;\n'
    })
    expect(fake.syncedCalls[0]?.documentUri).toMatch(
      /^file:\/\/\/repo\/src\/\.__orca_lsp_rev_[0-9a-f]+__\.ts$/
    )

    fake.emitPush({
      type: 'diagnostics',
      sessionKey: 'local|/repo|vtsls',
      serverId: 'vtsls',
      filePath: fake.syncedCalls[0]!.filePath,
      documentUri: fake.syncedCalls[0]!.documentUri,
      diagnostics: [
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
          severity: 1,
          message: 'False positive error'
        }
      ]
    })
    expect(harness.markers.get(originalModel.uri.toString())).toBeUndefined()

    await vi.advanceTimersByTimeAsync(20_000)
    const defProvider = harness.getActiveProvider<Monaco.languages.DefinitionProvider>(
      'definition',
      'typescript'
    )!
    const defs = await defProvider.provideDefinition(
      originalModel,
      new Position(1, 8),
      createFakeCancellationToken().token
    )
    const defList = Array.isArray(defs) ? defs : defs ? [defs] : []
    expect(defList[0]?.uri.toString()).toBe(originalModel.uri.toString())
    expect(fake.syncedCalls).toHaveLength(1)

    const refProvider = harness.getActiveProvider<Monaco.languages.ReferenceProvider>(
      'references',
      'typescript'
    )!
    const refs = await refProvider.provideReferences(
      originalModel,
      new Position(1, 8),
      { includeDeclaration: true },
      createFakeCancellationToken().token
    )
    expect(refs?.map((loc) => loc.uri.toString())).toEqual(['file:///repo/src/consumer.ts'])

    await vi.advanceTimersByTimeAsync(SHADOW_DOCUMENT_IDLE_TTL_MS)
    expect(attachment.isShadowOpen()).toBe(false)
    expect(fake.syncedCalls.at(-1)).toMatchObject({
      documentUri: fake.syncedCalls[0]!.documentUri,
      syncKind: 'close',
      isShadowDocument: true
    })

    attachment.dispose()
    registry.dispose()
  })

  it('serves cross-root shadow tokens without delta IDs and refreshes on viewport activation', async () => {
    vi.useFakeTimers()
    const harness = createFakeMonacoHarness()
    const requestedMethods: string[] = []
    const fake = createFakeLspClient(async (params) => {
      requestedMethods.push(params.method)
      if (params.method === 'textDocument/semanticTokens/full') {
        return {
          responses: [
            {
              serverId: 'basedpyright',
              sessionKey: 'local|/repo|basedpyright',
              result: {
                resultId: 'py-sem-1',
                data: [0, 4, 7, 0, 0]
              }
            }
          ]
        }
      }
      return { responses: [] }
    })

    fake.setSessions([
      {
        ...makeTestLspSession('basedpyright', ['python'], {
          semanticTokensProvider: {
            legend: { tokenTypes: ['function'], tokenModifiers: [] },
            full: { delta: true }
          }
        }),
        diffSnapshotStrategy: 'shadow-sibling',
        projectRoot: '/repo/renamed'
      }
    ])

    const sessions = fake.client.getSessionsForScope()
    fake.client.getSessionsForScope = (scope) =>
      sessions.filter((session) =>
        matchesLspSessionScope(hostRouteKey(LOCAL_LSP_HOST_ROUTE), session, scope)
      )
    const registry = new MonacoLspCapabilityRegistry({
      monaco: harness.monaco,
      client: fake.client
    })
    const originalModel = createFakeMonacoModel(
      'diff://original:tab-py:orig-v1:~-:local/repo/src/service.py',
      'python',
      'def compute() -> int:\n    return 1\n'
    )
    harness.models.set(originalModel.uri.toString(), originalModel)

    const semanticProvider =
      harness.getActiveProvider<Monaco.languages.DocumentSemanticTokensProvider>(
        'semanticTokensFull',
        'python'
      )!
    let refreshCount = 0
    semanticProvider.onDidChange?.(() => {
      refreshCount += 1
    })

    const attachment = attachDiffSnapshotModelToLsp({
      model: originalModel,
      baseContext: {
        route: LOCAL_LSP_HOST_ROUTE,
        worktree: 'id:wt-1',
        filePath: '/repo/src/service.py',
        languageId: 'python',
        documentUri: 'file:///repo/src/service.py'
      },
      liveWorkspaceContext: {
        route: LOCAL_LSP_HOST_ROUTE,
        worktree: 'id:wt-1',
        filePath: '/repo/renamed/service.py',
        languageId: 'python',
        documentUri: 'file:///repo/renamed/service.py'
      },
      snapshotIdentity: 'py-head-1',
      ensureSessionOnMount: false,
      allowSemanticTokens: false,
      registry
    })

    expect(refreshCount).toBe(0)
    expect(
      await semanticProvider.provideDocumentSemanticTokens(
        originalModel,
        null,
        createFakeCancellationToken().token
      )
    ).toBeNull()
    expect(fake.syncedCalls).toHaveLength(0)

    attachment.setSemanticTokensAllowed(true)
    expect(refreshCount).toBe(1)

    // Even with lastResultId + delta capability, shadow snapshots always request full tokens.
    const tokens = await semanticProvider.provideDocumentSemanticTokens(
      originalModel,
      'stale-result-id',
      createFakeCancellationToken().token
    )
    expect(requestedMethods).toEqual(['textDocument/semanticTokens/full'])
    expect(tokens && 'data' in tokens ? Array.from(tokens.data) : null).toEqual([0, 4, 7, 0, 0])
    expect(fake.syncedCalls).toHaveLength(1)
    expect(fake.syncedCalls[0]).toMatchObject({ syncKind: 'open', isShadowDocument: true })

    await vi.advanceTimersByTimeAsync(SHADOW_DOCUMENT_IDLE_TTL_MS)
    expect(attachment.isShadowOpen()).toBe(false)
    expect(fake.syncedCalls.at(-1)).toMatchObject({ syncKind: 'close', isShadowDocument: true })

    attachment.dispose()
    registry.dispose()
  })

  it('uses hunk-mapped coordinate projection for hover and semantic tokens when active session diffSnapshotStrategy is hunk-mapped', async () => {
    const harness = createFakeMonacoHarness()
    const fake = createFakeLspClient(async (params) => {
      if (params.method === 'textDocument/semanticTokens/full') {
        return {
          responses: [
            {
              serverId: 'rust-analyzer',
              sessionKey: 'local|/repo|rust-analyzer',
              result: {
                resultId: 'rs-sem-1',
                // Modified line 0 col 3 len 7 (`compute`), modified line 1 col 0 len 13 (`inserted_call`).
                data: [0, 3, 7, 0, 0, 1, 0, 13, 0, 0]
              }
            }
          ]
        }
      }
      const pos = isPlainRecord(params.lspParams) ? params.lspParams.position : null
      return {
        responses: [
          {
            serverId: 'rust-analyzer',
            sessionKey: 'local|/repo|rust-analyzer',
            result: { contents: `hover@${JSON.stringify(pos)}` }
          }
        ]
      }
    })
    fake.setSessions([
      {
        ...makeTestLspSession('rust-analyzer', ['rust'], {
          hoverProvider: true,
          semanticTokensProvider: {
            legend: { tokenTypes: ['function'], tokenModifiers: [] },
            full: { delta: true }
          }
        }),
        diffSnapshotStrategy: 'hunk-mapped'
      }
    ])
    const registry = new MonacoLspCapabilityRegistry({
      monaco: harness.monaco,
      client: fake.client
    })
    fake.confirmDocument('/repo/src/lib.rs', 'rust')
    const originalRustModel = createFakeMonacoModel(
      'diff://original:tab-rs:orig:~-:local/repo/src/lib.rs',
      'rust',
      'deleted_line();\nfn compute() {}\n'
    )
    harness.models.set(originalRustModel.uri.toString(), originalRustModel)

    let currentLineChanges: readonly Monaco.editor.ILineChange[] | null = null
    const mapper = new DiffHunkPositionMapper({
      getLineChanges: () => currentLineChanges
    })

    const semanticProvider =
      harness.getActiveProvider<Monaco.languages.DocumentSemanticTokensProvider>(
        'semanticTokensFull',
        'rust'
      )!
    let refreshCount = 0
    semanticProvider.onDidChange?.(() => {
      refreshCount += 1
    })

    const attachment = attachDiffSnapshotModelToLsp({
      model: originalRustModel,
      baseContext: {
        route: LOCAL_LSP_HOST_ROUTE,
        worktree: 'id:wt-1',
        filePath: '/repo/src/lib.rs',
        languageId: 'rust',
        documentUri: 'file:///repo/src/lib.rs'
      },
      snapshotIdentity: 'head-rs',
      hunkMapper: mapper,
      registry
    })

    // Before Monaco computes lineChanges, hunk-mapped semantic tokens wait without dispatching RPC.
    expect(
      await semanticProvider.provideDocumentSemanticTokens(
        originalRustModel,
        null,
        createFakeCancellationToken().token
      )
    ).toBeNull()
    expect(fake.requestCalls).toHaveLength(0)

    currentLineChanges = [
      {
        originalStartLineNumber: 1,
        originalEndLineNumber: 1,
        modifiedStartLineNumber: 0,
        modifiedEndLineNumber: 0,
        charChanges: undefined
      },
      {
        originalStartLineNumber: 2,
        originalEndLineNumber: 0,
        modifiedStartLineNumber: 2,
        modifiedEndLineNumber: 2,
        charChanges: undefined
      }
    ]
    const refreshesBeforeUpdate = refreshCount
    attachment.notifyDiffUpdated()
    expect(refreshCount).toBe(refreshesBeforeUpdate + 1)

    const semTokens = await semanticProvider.provideDocumentSemanticTokens(
      originalRustModel,
      'prev-rs-id',
      createFakeCancellationToken().token
    )
    expect(fake.requestCalls[0]?.params.method).toBe('textDocument/semanticTokens/full')
    expect(fake.requestCalls[0]?.params.documentUri).toBe('file:///repo/src/lib.rs')
    expect(semTokens && 'data' in semTokens ? Array.from(semTokens.data) : null).toEqual([
      1, 3, 7, 0, 0
    ])
    expect(semTokens?.resultId).toBeUndefined()
    expect(fake.syncedCalls).toHaveLength(0)

    const hoverProvider = harness.getActiveProvider<Monaco.languages.HoverProvider>(
      'hover',
      'rust'
    )!
    expect(
      await hoverProvider.provideHover(
        originalRustModel,
        new Position(1, 3),
        createFakeCancellationToken().token
      )
    ).toBeNull()
    expect(fake.requestCalls).toHaveLength(1)

    const hover = await hoverProvider.provideHover(
      originalRustModel,
      new Position(2, 5),
      createFakeCancellationToken().token
    )
    expect(hover?.contents[0]?.value).toBe('hover@{"line":0,"character":4}')
    expect(fake.requestCalls[1]?.params.documentUri).toBe('file:///repo/src/lib.rs')
    expect(fake.syncedCalls).toHaveLength(0)

    attachment.dispose()
    registry.dispose()
  })
})
