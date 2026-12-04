import type * as Monaco from 'monaco-editor'
import { Position } from 'monaco-editor/esm/vs/editor/common/core/position.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LOCAL_LSP_HOST_ROUTE } from '../../../../runtime/lsp/lsp-runtime-client'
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
      registry
    })

    expect(fake.syncedCalls).toHaveLength(0)
    const semanticProvider =
      harness.getActiveProvider<Monaco.languages.DocumentSemanticTokensProvider>(
        'semanticTokensFull',
        'typescript'
      )!
    await semanticProvider.provideDocumentSemanticTokens(
      originalModel,
      null,
      createFakeCancellationToken().token
    )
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

  it('uses hunk-mapped coordinate projection when active session diffSnapshotStrategy is hunk-mapped', async () => {
    const harness = createFakeMonacoHarness()
    const fake = createFakeLspClient(async (params) => {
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
        ...makeTestLspSession('rust-analyzer', ['rust'], { hoverProvider: true }),
        diffSnapshotStrategy: 'hunk-mapped'
      }
    ])
    const registry = new MonacoLspCapabilityRegistry({
      monaco: harness.monaco,
      client: fake.client
    })
    const originalRustModel = createFakeMonacoModel(
      'diff://original:tab-rs:orig:~-:local/repo/src/lib.rs',
      'rust',
      'deleted_line();\nfn compute() {}\n'
    )
    harness.models.set(originalRustModel.uri.toString(), originalRustModel)

    const mapper = new DiffHunkPositionMapper({
      getLineChanges: () => [
        {
          originalStartLineNumber: 1,
          originalEndLineNumber: 1,
          modifiedStartLineNumber: 0,
          modifiedEndLineNumber: 0,
          charChanges: undefined
        }
      ]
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
    expect(fake.requestCalls).toHaveLength(0)

    const hover = await hoverProvider.provideHover(
      originalRustModel,
      new Position(2, 5),
      createFakeCancellationToken().token
    )
    expect(hover?.contents[0]?.value).toBe('hover@{"line":0,"character":4}')
    expect(fake.requestCalls[0]?.params.documentUri).toBe('file:///repo/src/lib.rs')
    expect(fake.syncedCalls).toHaveLength(0)

    attachment.dispose()
    registry.dispose()
  })
})
