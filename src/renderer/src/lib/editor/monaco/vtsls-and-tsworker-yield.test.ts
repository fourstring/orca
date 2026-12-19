import { describe, expect, it, vi } from 'vitest'
import { LspServerDescriptorSchema } from '../../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import { VTSLS_SERVER_DESCRIPTOR } from '../../../../../shared/lsp/server-descriptors/builtin/vtsls-server-descriptor'
import type { LspSessionStatusSnapshot } from '../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { LOCAL_LSP_HOST_ROUTE, hostRouteKey } from '@/runtime/lsp/lsp-runtime-client'
import { LspSessionStateStore } from '@/runtime/lsp/lsp-session-state-store'
import {
  DEFAULT_FALLBACK_TS_MODE_CONFIGURATION,
  YIELDED_TS_MODE_CONFIGURATION,
  hasActiveTsJsLspSession,
  installMonacoTsWorkerProviderGate,
  installMonacoTsWorkerYield,
  type MonacoTsModeConfiguration
} from './monaco-ts-worker-idle-stop'

function makeSession(
  serverId: string,
  languageIds: string[],
  state: LspSessionStatusSnapshot['state']
): LspSessionStatusSnapshot {
  return {
    sessionKey: `local|/repo|${serverId}`,
    serverId,
    displayName: serverId,
    languageIds,
    state,
    projectRoot: '/repo',
    executionHostId: 'local',
    trustedWorkspace: true
  }
}

function createFakeTsDefaults(initial: MonacoTsModeConfiguration) {
  let current: MonacoTsModeConfiguration = { ...initial }
  const setModeConfiguration = vi.fn((next: MonacoTsModeConfiguration) => {
    current = { ...next }
  })
  return {
    get modeConfiguration() {
      return current
    },
    setModeConfiguration
  }
}

describe('VTSLS_SERVER_DESCRIPTOR & Monaco tsWorker yield', () => {
  it('defines a valid builtin vtsls descriptor with command candidates, rich settings, and untrusted lockdown', () => {
    expect(LspServerDescriptorSchema.parse(VTSLS_SERVER_DESCRIPTOR)).toBeTruthy()
    expect(VTSLS_SERVER_DESCRIPTOR.id).toBe('vtsls')
    expect(VTSLS_SERVER_DESCRIPTOR.languageIds).toEqual([
      'typescript',
      'typescriptreact',
      'javascript',
      'javascriptreact'
    ])
    expect(VTSLS_SERVER_DESCRIPTOR.rootMarkers).toEqual([
      'tsconfig.json',
      'jsconfig.json',
      'package.json'
    ])
    expect(VTSLS_SERVER_DESCRIPTOR.singleFileSupport).toBe(true)
    expect(VTSLS_SERVER_DESCRIPTOR.diffSnapshotStrategy).toBe('shadow-sibling')
    expect(VTSLS_SERVER_DESCRIPTOR.heavyweight).toBe(true)
    expect(VTSLS_SERVER_DESCRIPTOR.source).toBe('builtin')

    expect(VTSLS_SERVER_DESCRIPTOR.commandCandidates).toEqual([
      {
        command: 'node_modules/.bin/vtsls',
        args: ['--stdio'],
        source: 'workspace',
        requiresWorkspaceTrust: true
      },
      { command: 'vtsls', args: ['--stdio'], source: 'system' },
      { command: 'bunx', args: ['--bun', '@vtsls/language-server', '--stdio'], source: 'managed' },
      { command: 'npx', args: ['--yes', '@vtsls/language-server', '--stdio'], source: 'managed' }
    ])

    expect(VTSLS_SERVER_DESCRIPTOR.defaultSettings).toMatchObject({
      vtsls: {
        autoUseWorkspaceTsdk: true,
        experimental: { completion: { enableServerSideFuzzyMatch: true } }
      },
      typescript: {
        preferences: { includePackageJsonAutoImports: 'auto', preferTypeOnlyAutoImports: true },
        inlayHints: {
          parameterNames: { enabled: 'all' },
          variableTypes: { enabled: true },
          functionLikeReturnTypes: { enabled: true }
        }
      }
    })

    expect(VTSLS_SERVER_DESCRIPTOR.workspaceTrust?.allowUntrustedStaticMode).toBe(true)
    expect(VTSLS_SERVER_DESCRIPTOR.workspaceTrust?.untrustedSettings).toMatchObject({
      vtsls: { autoUseWorkspaceTsdk: false, tsserver: { globalTsdk: null, globalPlugins: [] } },
      typescript: { tsdk: null, tsserver: { pluginPaths: [], globalPlugins: [] } }
    })
  })

  it('yields built-in TS/JS modeConfiguration when a TS/JS LSP session is ready and restores fallback on error', () => {
    const store = new LspSessionStateStore()
    const hostKey = hostRouteKey(LOCAL_LSP_HOST_ROUTE)
    const typescriptDefaults = createFakeTsDefaults(DEFAULT_FALLBACK_TS_MODE_CONFIGURATION)
    const javascriptDefaults = createFakeTsDefaults(DEFAULT_FALLBACK_TS_MODE_CONFIGURATION)

    const dispose = installMonacoTsWorkerYield(
      { typescript: { typescriptDefaults, javascriptDefaults } },
      {
        getSessionsForScope: (scope) => store.getSessionsForScope(scope),
        subscribeSessions: (listener) => store.subscribeSessions(listener)
      }
    )

    // Non-TS/JS LSP sessions and 'starting' sessions do not trigger yield.
    store.upsertSessions(hostKey, [makeSession('rust-analyzer', ['rust'], 'ready')])
    expect(typescriptDefaults.modeConfiguration.completionItems).toBe(true)
    store.upsertSessions(hostKey, [makeSession('vtsls', ['typescript'], 'starting')])
    expect(typescriptDefaults.modeConfiguration.completionItems).toBe(true)

    // Ready vtsls yields both typescriptDefaults and javascriptDefaults.
    store.upsertSessions(hostKey, [
      makeSession(
        'vtsls',
        ['typescript', 'typescriptreact', 'javascript', 'javascriptreact'],
        'ready'
      )
    ])
    expect(typescriptDefaults.modeConfiguration).toEqual(YIELDED_TS_MODE_CONFIGURATION)
    expect(javascriptDefaults.modeConfiguration).toEqual(YIELDED_TS_MODE_CONFIGURATION)
    expect(typescriptDefaults.setModeConfiguration).toHaveBeenCalledTimes(1)

    // Indexing keeps yield active; error restores fallback.
    store.upsertSessions(hostKey, [makeSession('vtsls', ['typescript'], 'indexing')])
    expect(hasActiveTsJsLspSession(store.getSessionsForScope())).toBe(true)
    expect(typescriptDefaults.setModeConfiguration).toHaveBeenCalledTimes(1)

    store.upsertSessions(hostKey, [makeSession('vtsls', ['typescript'], 'error')])
    expect(typescriptDefaults.modeConfiguration).toEqual(DEFAULT_FALLBACK_TS_MODE_CONFIGURATION)
    expect(javascriptDefaults.modeConfiguration).toEqual(DEFAULT_FALLBACK_TS_MODE_CONFIGURATION)

    dispose()
  })

  it('gates built-in _worker adapters on modeConfiguration while leaving LSP bridge providers untouched', () => {
    const typescriptDefaults = createFakeTsDefaults(DEFAULT_FALLBACK_TS_MODE_CONFIGURATION)
    const javascriptDefaults = createFakeTsDefaults(DEFAULT_FALLBACK_TS_MODE_CONFIGURATION)
    const languages = {
      registerCompletionItemProvider: (_lang: unknown, provider: unknown) => provider,
      registerHoverProvider: (_lang: unknown, provider: unknown) => provider,
      registerSignatureHelpProvider: () => ({ dispose: () => {} }),
      registerDefinitionProvider: () => ({ dispose: () => {} }),
      registerReferenceProvider: () => ({ dispose: () => {} }),
      registerDocumentHighlightProvider: () => ({ dispose: () => {} }),
      registerRenameProvider: () => ({ dispose: () => {} }),
      registerCodeActionProvider: () => ({ dispose: () => {} }),
      registerInlayHintsProvider: () => ({ dispose: () => {} }),
      registerDocumentSymbolProvider: () => ({ dispose: () => {} }),
      registerDocumentRangeFormattingEditProvider: () => ({ dispose: () => {} }),
      registerOnTypeFormattingEditProvider: () => ({ dispose: () => {} })
    }

    installMonacoTsWorkerProviderGate({
      typescript: { typescriptDefaults, javascriptDefaults },
      languages
    })

    const workerCalls = vi.fn()
    const builtinSuggest = {
      _worker: workerCalls,
      provideCompletionItems: () => {
        workerCalls()
        return { suggestions: ['fallback'] }
      }
    }
    const lspHover = {
      provideHover: () => ({ contents: [{ value: 'from vtsls' }] })
    }

    languages.registerCompletionItemProvider('typescript', builtinSuggest)
    languages.registerHoverProvider('typescript', lspHover)

    expect(builtinSuggest.provideCompletionItems()).toEqual({ suggestions: ['fallback'] })
    expect(workerCalls).toHaveBeenCalledTimes(1)

    typescriptDefaults.setModeConfiguration(YIELDED_TS_MODE_CONFIGURATION)
    expect(builtinSuggest.provideCompletionItems()).toBeUndefined()
    expect(workerCalls).toHaveBeenCalledTimes(1)
    expect(lspHover.provideHover()).toEqual({ contents: [{ value: 'from vtsls' }] })
  })
})
