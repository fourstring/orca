import path from 'node:path'
import { describe, expect, it } from 'vitest'
import type { Plugin, ResolvedConfig, Rollup } from 'vite'
import {
  createAuxiliaryEntryIsolationGuardPlugin,
  normalizeRollupModulePath,
  type AuxiliaryEntryIsolationGuardOptions
} from './auxiliary-entry-isolation-guard'
import type { ReachableModuleGraphNode } from './reachable-module-closure'

const leaf: ReachableModuleGraphNode = { importedIds: [], dynamicallyImportedIds: [] }

function runGuardPluginHooks(args: {
  options?: AuxiliaryEntryIsolationGuardOptions
  viteRoot?: string
  input: Rollup.InputOption
  graph: Readonly<Record<string, ReachableModuleGraphNode>>
  priorBuildError?: Error
}): void {
  const plugin: Plugin = createAuxiliaryEntryIsolationGuardPlugin(args.options)
  expect(plugin.apply).toBe('build')

  const configResolved =
    typeof plugin.configResolved === 'function'
      ? plugin.configResolved
      : plugin.configResolved?.handler
  const buildStart =
    typeof plugin.buildStart === 'function' ? plugin.buildStart : plugin.buildStart?.handler
  const buildEnd =
    typeof plugin.buildEnd === 'function' ? plugin.buildEnd : plugin.buildEnd?.handler
  if (!configResolved || !buildStart || !buildEnd) {
    throw new Error('Expected configResolved, buildStart, and buildEnd hooks on guard plugin.')
  }

  if (args.viteRoot !== undefined) {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: configResolved reads only `config.root`.
    void configResolved.call({} as never, { root: args.viteRoot } as ResolvedConfig)
  }

  const hookContext = {
    getModuleIds: () => Object.keys(args.graph)[Symbol.iterator](),
    getModuleInfo: (id: string) => args.graph[id] ?? null,
    error: (err: string | Rollup.RollupError): never => {
      throw new Error(typeof err === 'string' ? err : err.message)
    }
  }

  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Minimal NormalizedInputOptions double supplying only `input` read by buildStart.
  const inputOptions = { input: args.input } as Rollup.NormalizedInputOptions
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Hook only invokes getModuleIds, getModuleInfo, and error on Rollup's PluginContext.
  const rollupCtx = hookContext as unknown as Rollup.PluginContext
  void buildStart.call(rollupCtx, inputOptions)
  void buildEnd.call(rollupCtx, args.priorBuildError)
}

describe('createAuxiliaryEntryIsolationGuardPlugin', () => {
  it('derives repo root from Vite configResolved renderer root and fails closed when auxiliary-main.tsx is absent', () => {
    expect(() =>
      runGuardPluginHooks({
        options: { pathNamespace: path.posix },
        viteRoot: '/workspace/orca/src/renderer',
        input: {
          index: '/workspace/orca/src/renderer/index.html',
          auxiliary: '/workspace/orca/src/renderer/auxiliary.html'
        },
        graph: {
          '/workspace/orca/src/renderer/src/main.tsx': {
            importedIds: ['/workspace/orca/src/renderer/src/App.tsx'],
            dynamicallyImportedIds: []
          },
          '/workspace/orca/src/renderer/src/App.tsx': leaf
        }
      })
    ).toThrow(
      '[auxiliary-entry-isolation-guard] Auxiliary HTML entry is configured, but expected entry module "src/renderer/src/auxiliary-main.tsx" (/workspace/orca/src/renderer/src/auxiliary-main.tsx) was not found in Rollup\'s module graph.'
    )
  })

  it('rejects forbidden primary-only modules in static closure across POSIX and win32 drive-letter cases while ignoring dynamic imports', () => {
    expect(
      normalizeRollupModulePath('c:/Users/dev/orca/src/renderer/src/auxiliary-main.tsx', path.win32)
    ).toBe('C:\\Users\\dev\\orca\\src\\renderer\\src\\auxiliary-main.tsx')

    expect(() =>
      runGuardPluginHooks({
        options: { pathNamespace: path.posix },
        viteRoot: '/workspace/orca/src/renderer',
        input: {
          index: '/workspace/orca/src/renderer/index.html',
          auxiliary: '/workspace/orca/src/renderer/auxiliary.html'
        },
        graph: {
          '/workspace/orca/src/renderer/src/auxiliary-main.tsx?commonjs-entry': {
            importedIds: ['\0vite/preload-helper.js', '/workspace/orca/src/renderer/src/shell.ts'],
            dynamicallyImportedIds: []
          },
          '\0vite/preload-helper.js': leaf,
          '/workspace/orca/src/renderer/src/shell.ts': {
            importedIds: [
              '/workspace/orca/src/renderer/src/lib/pane-manager/terminal-rendering/pane-webgl-renderer.ts?v=123',
              '/workspace/orca/src/renderer/src/App.tsx'
            ],
            dynamicallyImportedIds: []
          },
          '/workspace/orca/src/renderer/src/lib/pane-manager/terminal-rendering/pane-webgl-renderer.ts?v=123':
            leaf,
          '/workspace/orca/src/renderer/src/App.tsx': leaf
        }
      })
    ).toThrow(
      '[auxiliary-entry-isolation-guard] Forbidden primary-only module reachable from auxiliary-main.tsx: src/renderer/src/App.tsx, src/renderer/src/lib/pane-manager/terminal-rendering/pane-webgl-renderer.ts'
    )

    expect(() =>
      runGuardPluginHooks({
        options: { pathNamespace: path.win32 },
        viteRoot: 'C:\\Users\\dev\\orca\\src\\renderer',
        input: {
          index: 'C:\\Users\\dev\\orca\\src\\renderer\\index.html',
          auxiliary: 'c:\\Users\\dev\\orca\\src\\renderer\\auxiliary.html'
        },
        graph: {
          'c:/Users/dev/orca/src/renderer/src/auxiliary-main.tsx': {
            importedIds: ['C:\\Users\\dev\\orca\\src\\renderer\\src\\bridge.ts'],
            dynamicallyImportedIds: []
          },
          'C:\\Users\\dev\\orca\\src\\renderer\\src\\bridge.ts': {
            importedIds: [
              'c:/Users/dev/orca/src/renderer/src/components/browser-pane/host-guest/client-pages/browser-client-page-renderer-installation.ts?import'
            ],
            dynamicallyImportedIds: []
          },
          'c:/Users/dev/orca/src/renderer/src/components/browser-pane/host-guest/client-pages/browser-client-page-renderer-installation.ts?import':
            leaf
        }
      })
    ).toThrow(
      '[auxiliary-entry-isolation-guard] Forbidden primary-only module reachable from auxiliary-main.tsx: src/renderer/src/components/browser-pane/host-guest/client-pages/browser-client-page-renderer-installation.ts'
    )

    expect(() =>
      runGuardPluginHooks({
        options: { pathNamespace: path.win32 },
        viteRoot: 'C:\\Users\\dev\\orca\\src\\renderer',
        input: {
          index: 'C:\\Users\\dev\\orca\\src\\renderer\\index.html',
          auxiliary: 'C:\\Users\\dev\\orca\\src\\renderer\\auxiliary.html'
        },
        graph: {
          'C:/Users/dev/orca/src/renderer/src/main.tsx': {
            importedIds: ['C:/Users/dev/orca/src/renderer/src/App.tsx'],
            dynamicallyImportedIds: []
          },
          'C:/Users/dev/orca/src/renderer/src/App.tsx': leaf,
          'c:/Users/dev/orca/src/renderer/src/auxiliary-main.tsx': {
            importedIds: [
              'C:/Users/dev/orca/src/renderer/src/app-shell/multi-window/AuxiliaryWorkbenchRoot.tsx'
            ],
            dynamicallyImportedIds: []
          },
          'C:/Users/dev/orca/src/renderer/src/app-shell/multi-window/AuxiliaryWorkbenchRoot.tsx': {
            importedIds: [],
            dynamicallyImportedIds: [
              'C:/Users/dev/orca/src/renderer/src/components/tab-group/TabGroupSplitLayout.tsx'
            ]
          },
          'C:/Users/dev/orca/src/renderer/src/components/tab-group/TabGroupSplitLayout.tsx': {
            importedIds: [
              'C:/Users/dev/orca/src/renderer/src/components/browser-pane/host-guest/client-pages/browser-client-page-renderer-installation.ts'
            ],
            dynamicallyImportedIds: []
          },
          'C:/Users/dev/orca/src/renderer/src/components/browser-pane/host-guest/client-pages/browser-client-page-renderer-installation.ts':
            leaf
        }
      })
    ).not.toThrow()
  })
})
