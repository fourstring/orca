import { afterEach, describe, expect, it } from 'vitest'
import { LOCAL_LSP_HOST_ROUTE } from '../../../../runtime/lsp/lsp-runtime-client'
import {
  clearLspSemanticTokensActiveForTesting,
  isLspSemanticTokensActiveForModel,
  onLspSemanticTokensActiveChanged
} from './lsp-model-context-store'
import {
  createFakeCancellationToken,
  createFakeLspClient,
  createFakeMonacoHarness,
  createFakeMonacoModel,
  makeTestLspSession
} from './monaco-lsp-bridge-test-harness'
import { MonacoLspCapabilityRegistry } from './monaco-lsp-capability-registry'
import { requestReadyLspDocument } from './lsp-ready-document-request'
import type * as Monaco from 'monaco-editor'

const SEMANTIC_CAPS = {
  semanticTokensProvider: {
    legend: { tokenTypes: ['variable', 'function'], tokenModifiers: ['declaration'] },
    full: true
  }
}

describe('LSP semantic-token syntax overlay recovery (#20)', () => {
  afterEach(() => {
    clearLspSemanticTokensActiveForTesting()
  })

  it('accepts an in-flight indexing result after readiness but not after a process replacement', async () => {
    const session = {
      ...makeTestLspSession('vtsls', ['typescript'], SEMANTIC_CAPS, 'indexing'),
      serviceGeneration: 4
    }
    const context = {
      route: LOCAL_LSP_HOST_ROUTE,
      filePath: '/repo/ready.ts',
      documentUri: 'file:///repo/ready.ts',
      languageId: 'typescript'
    }
    const fake = createFakeLspClient(() => {
      fake.emitPush({ type: 'sessionStatus', session: { ...session, state: 'ready' } })
      return {
        responses: [
          { serverId: session.serverId, sessionKey: session.sessionKey, result: { data: [] } }
        ]
      }
    })
    fake.setSessions([session])
    fake.confirmDocument(context.filePath, context.languageId)
    const result = await requestReadyLspDocument(
      fake.client,
      context,
      'textDocument/semanticTokens/full',
      {
        textDocument: { uri: context.documentUri }
      }
    )
    expect(result.status).toBe('ok')
    if (result.status !== 'ok') {
      throw new Error('Expected a valid empty response')
    }
    const [response] = result.responses
    expect(response.result).toEqual({ data: [] })
    expect(response.isCurrent()).toBe(true)
    expect(response.isSameSession()).toBe(true)
    fake.emitPush({
      type: 'sessionStatus',
      session: { ...session, state: 'ready', serviceGeneration: 5 }
    })
    expect(response.isCurrent()).toBe(false)
    expect(response.isSameSession()).toBe(false)
    fake.client.dispose()
  })

  it('clears active semantic-token flags and notifies listeners when the last semantic-token server stops', async () => {
    const harness = createFakeMonacoHarness()
    const fake = createFakeLspClient(async () => ({
      responses: [
        {
          serverId: 'vtsls',
          sessionKey: 'local|/repo-a|vtsls',
          result: { resultId: '1', data: [0, 0, 5, 0, 0] }
        }
      ]
    }))
    fake.setSessions([
      {
        ...makeTestLspSession('vtsls', ['typescript'], SEMANTIC_CAPS),
        sessionKey: 'local|/repo-a|vtsls',
        projectRoot: '/repo-a'
      }
    ])

    const registry = new MonacoLspCapabilityRegistry({
      monaco: harness.monaco,
      client: fake.client
    })
    const model = createFakeMonacoModel(
      'file:///repo-a/src/app.ts',
      'typescript',
      'const value = 1\n'
    )
    harness.models.set(model.uri.toString(), model)
    registry.registerModelContext(model.uri.toString(), {
      route: LOCAL_LSP_HOST_ROUTE,
      worktree: '/repo-a',
      filePath: '/repo-a/src/app.ts',
      languageId: 'typescript',
      monacoLanguageId: 'typescript',
      documentUri: 'file:///repo-a/src/app.ts'
    })

    fake.confirmDocument('/repo-a/src/app.ts', 'typescript')
    const changes: { uri: string; active: boolean }[] = []
    const unsubscribe = onLspSemanticTokensActiveChanged((uri, active) => {
      changes.push({ uri, active })
    })

    const provider = harness.getActiveProvider<Monaco.languages.DocumentSemanticTokensProvider>(
      'semanticTokensFull',
      'typescript'
    )
    expect(provider).toBeDefined()
    const tokens = await provider!.provideDocumentSemanticTokens(
      model,
      null,
      createFakeCancellationToken().token
    )
    expect(tokens).not.toBeNull()
    expect(isLspSemanticTokensActiveForModel(model.uri.toString())).toBe(true)

    // Stopping the last semantic-token server empties the ready set -> overlay suppression must clear immediately.
    fake.setSessions([])
    expect(isLspSemanticTokensActiveForModel(model.uri.toString())).toBe(false)
    expect(changes).toEqual([
      { uri: 'file:///repo-a/src/app.ts', active: true },
      { uri: 'file:///repo-a/src/app.ts', active: false }
    ])

    unsubscribe()
    registry.dispose()
  })

  it('scopes semantic-token recovery per workspace and rejects late responses arriving after server stop', async () => {
    const harness = createFakeMonacoHarness()
    let resolveDelayed!: (value: {
      responses: { serverId: string; sessionKey: string; result: unknown }[]
    }) => void
    let callCount = 0
    let started!: () => void
    const pending = new Promise<void>((resolve) => {
      started = resolve
    })
    const fake = createFakeLspClient(async () => {
      callCount += 1
      if (callCount <= 2) {
        return {
          responses: [
            {
              serverId: 'vtsls',
              sessionKey: callCount === 1 ? 'local|/repo-a|vtsls' : 'local|/repo-b|vtsls',
              result: { data: [0, 0, 5, 0, 0] }
            }
          ]
        }
      }
      return new Promise((resolve) => {
        resolveDelayed = resolve
        started()
      })
    })

    const sessionA = {
      ...makeTestLspSession('vtsls', ['typescript'], SEMANTIC_CAPS),
      sessionKey: 'local|/repo-a|vtsls',
      projectRoot: '/repo-a'
    }
    const sessionB = {
      ...makeTestLspSession('vtsls', ['typescript'], SEMANTIC_CAPS),
      sessionKey: 'local|/repo-b|vtsls',
      projectRoot: '/repo-b'
    }
    let currentSessions = [sessionA, sessionB]
    fake.client.getSessionsForScope = (scope) =>
      currentSessions.filter((session) =>
        scope?.filePath ? scope.filePath.startsWith(`${session.projectRoot}/`) : true
      )
    const updateSessions = (next: typeof currentSessions): void => {
      currentSessions = next
      fake.setSessions(next)
    }
    updateSessions([sessionA, sessionB])
    fake.confirmDocument('/repo-a/src/a.ts', 'typescript')
    fake.confirmDocument('/repo-b/src/b.ts', 'typescript')

    const registry = new MonacoLspCapabilityRegistry({
      monaco: harness.monaco,
      client: fake.client
    })
    const modelA = createFakeMonacoModel('file:///repo-a/src/a.ts', 'typescript', 'const a = 1\n')
    const modelB = createFakeMonacoModel('file:///repo-b/src/b.ts', 'typescript', 'const b = 1\n')
    harness.models.set(modelA.uri.toString(), modelA)
    harness.models.set(modelB.uri.toString(), modelB)
    registry.registerModelContext(modelA.uri.toString(), {
      route: LOCAL_LSP_HOST_ROUTE,
      worktree: '/repo-a',
      filePath: '/repo-a/src/a.ts',
      languageId: 'typescript',
      monacoLanguageId: 'typescript',
      documentUri: 'file:///repo-a/src/a.ts'
    })
    registry.registerModelContext(modelB.uri.toString(), {
      route: LOCAL_LSP_HOST_ROUTE,
      worktree: '/repo-b',
      filePath: '/repo-b/src/b.ts',
      languageId: 'typescript',
      monacoLanguageId: 'typescript',
      documentUri: 'file:///repo-b/src/b.ts'
    })

    const provider = harness.getActiveProvider<Monaco.languages.DocumentSemanticTokensProvider>(
      'semanticTokensFull',
      'typescript'
    )!
    await provider.provideDocumentSemanticTokens(modelA, null, createFakeCancellationToken().token)
    await provider.provideDocumentSemanticTokens(modelB, null, createFakeCancellationToken().token)
    expect(isLspSemanticTokensActiveForModel(modelA.uri.toString())).toBe(true)
    expect(isLspSemanticTokensActiveForModel(modelB.uri.toString())).toBe(true)

    // Stopping workspace A's server clears A while leaving workspace B's semantic tokens active.
    updateSessions([{ ...sessionA, state: 'stopped' }, sessionB])
    expect(isLspSemanticTokensActiveForModel(modelA.uri.toString())).toBe(false)
    expect(isLspSemanticTokensActiveForModel(modelB.uri.toString())).toBe(true)

    // An in-flight request for B that settles AFTER B stops must not re-enable suppression.
    const inflight = provider.provideDocumentSemanticTokens(
      modelB,
      null,
      createFakeCancellationToken().token
    )
    await pending
    updateSessions([
      { ...sessionA, state: 'stopped' },
      { ...sessionB, state: 'stopped' }
    ])
    expect(isLspSemanticTokensActiveForModel(modelB.uri.toString())).toBe(false)

    resolveDelayed({
      responses: [
        { serverId: 'vtsls', sessionKey: sessionB.sessionKey, result: { data: [0, 0, 5, 0, 0] } }
      ]
    })
    expect(await inflight).toBeNull()
    expect(isLspSemanticTokensActiveForModel(modelB.uri.toString())).toBe(false)

    registry.dispose()
  })
})
