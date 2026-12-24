import { withFixtureLspDocuments } from '@/lib/editor/lsp/monaco-bridge/lsp-document-sync-fixture'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import { getDefaultSettings } from '../../../../../shared/orca-profiles/constants'
import { MATCH_TERMINAL_APP_THEME } from '../../../../../shared/plugins/appearance/plugin-theme-settings'
import type {
  LspRequestParams,
  LspRequestResult,
  LspSessionStatusSnapshot
} from '../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { defineFixture } from '../../../component-fixtures/component-fixture'
import { makeRepo, makeWorktree } from '../../worktree-jump/worktree-jump-palette-test-fixtures'
import type { LspRuntimeClient } from '@/runtime/lsp/lsp-runtime-client'
import { monaco } from '@/lib/editor/monaco/monaco-setup'
import {
  MonacoLspCapabilityRegistry,
  setMonacoLspCapabilityRegistryForTesting
} from '@/lib/editor/lsp/monaco-bridge/monaco-lsp-capability-registry'
import { synthesizeTerminalAppTheme } from '@/app-shell/appearance/terminal-app-theme'
import { browserColorProbe } from '@/app-shell/appearance/plugin-theme-tokens'
import { derivePluginMonacoTheme } from '@/lib/editor/appearance/plugin-monaco-theme'
import { useCodeEditorThemeStore } from '@/store/appearance/code-editor-theme'
import MonacoEditor from './MonacoEditor'

const ROOT = '/Users/dev/py-semantic'
const FILE_PATH = `${ROOT}/src/analyzer.py`
const repo = { ...makeRepo(), path: ROOT, displayName: 'py-semantic' }
const worktree = makeWorktree('wt-py-sem', 'py-semantic', { path: ROOT, isMainWorktree: true })

const PYTHON_SAMPLE = [
  '# Semantic highlighting powered by BasedPyright + Orca theme',
  'from dataclasses import dataclass',
  'import math',
  '',
  'MAX_WEIGHT = 1.0',
  '',
  '@dataclass',
  'class MetricEngine:',
  '    scale: float = MAX_WEIGHT',
  '',
  '    def compute(self, values: list[float]) -> float:',
  '        note = f"""',
  '        scale={self.scale:.2f}',
  '        """',
  '        total = sum(values) * self.scale',
  '        if total > 0 and note:',
  '            return legacy_round(math.sqrt(total))',
  '        return 0.0'
].join('\n')

const TOKEN_TYPES = [
  'namespace',
  'class',
  'decorator',
  'function',
  'method',
  'parameter',
  'selfParameter',
  'property',
  'variable',
  'builtinType'
] as const

const TOKEN_MODIFIERS = ['declaration', 'definition', 'readonly', 'deprecated'] as const

type AbsToken = readonly [
  line: number,
  col: number,
  len: number,
  type: (typeof TOKEN_TYPES)[number],
  mods?: readonly (typeof TOKEN_MODIFIERS)[number][]
]

function encodeTokens(tokens: readonly AbsToken[]): number[] {
  const data: number[] = []
  let prevLine = 0
  let prevCol = 0
  for (const [line, col, len, type, mods = []] of tokens) {
    const deltaLine = line - prevLine
    const deltaCol = deltaLine === 0 ? col - prevCol : col
    const typeIdx = TOKEN_TYPES.indexOf(type)
    let modMask = 0
    for (const mod of mods) {
      modMask |= 1 << TOKEN_MODIFIERS.indexOf(mod)
    }
    data.push(deltaLine, deltaCol, len, typeIdx, modMask)
    prevLine = line
    prevCol = col
  }
  return data
}

const SEMANTIC_DATA = encodeTokens([
  [1, 5, 11, 'namespace'],
  [1, 24, 9, 'decorator'],
  [2, 7, 4, 'namespace'],
  [4, 0, 10, 'variable', ['declaration', 'readonly']],
  [6, 1, 9, 'decorator'],
  [7, 6, 12, 'class', ['declaration']],
  [8, 4, 5, 'property', ['declaration']],
  [8, 11, 5, 'builtinType'],
  [8, 19, 10, 'variable', ['readonly']],
  [10, 8, 7, 'method', ['declaration']],
  [10, 16, 4, 'selfParameter', ['declaration']],
  [10, 22, 6, 'parameter', ['declaration']],
  [10, 30, 4, 'builtinType'],
  [10, 35, 5, 'builtinType'],
  [10, 45, 5, 'builtinType'],
  [11, 8, 4, 'variable', ['declaration']],
  [12, 15, 4, 'selfParameter'],
  [12, 20, 5, 'property'],
  [14, 8, 5, 'variable', ['declaration']],
  [14, 16, 3, 'function'],
  [14, 20, 6, 'parameter'],
  [14, 30, 4, 'selfParameter'],
  [14, 35, 5, 'property'],
  [15, 11, 5, 'variable'],
  [15, 25, 4, 'variable'],
  [16, 19, 12, 'function', ['deprecated']],
  [16, 32, 4, 'namespace'],
  [16, 37, 4, 'function'],
  [16, 42, 5, 'variable']
])

const openFile: OpenFile = {
  id: FILE_PATH,
  filePath: FILE_PATH,
  relativePath: 'src/analyzer.py',
  worktreeId: worktree.id,
  language: 'python',
  isDirty: false,
  mode: 'edit'
}

const SESSION: LspSessionStatusSnapshot = {
  sessionKey: `local|${ROOT}|basedpyright`,
  serverId: 'basedpyright',
  displayName: 'BasedPyright',
  languageIds: ['python'],
  state: 'ready',
  projectRoot: ROOT,
  executionHostId: LOCAL_EXECUTION_HOST_ID,
  trustedWorkspace: true,
  capabilities: {
    semanticTokensProvider: {
      legend: { tokenTypes: [...TOKEN_TYPES], tokenModifiers: [...TOKEN_MODIFIERS] },
      full: true
    }
  }
}

function createSemanticClient(): LspRuntimeClient {
  const handleRequest = (params: LspRequestParams): LspRequestResult =>
    params.method === 'textDocument/semanticTokens/full'
      ? {
          responses: [
            {
              serverId: 'basedpyright',
              sessionKey: SESSION.sessionKey,
              result: { resultId: 'sem-1', data: SEMANTIC_DATA }
            }
          ]
        }
      : { responses: [] }
  const noopUnsub = (): (() => void) => () => {}
  return withFixtureLspDocuments({
    ensureSession: async () => ({ sessions: [SESSION] }),
    syncDocument: async () => ({ syncedSessions: [SESSION.sessionKey] }),
    request: async (_route, params) => handleRequest(params),
    notify: async () => ({ deliveredSessions: [] }),
    applyWorkspaceEdit: async () => ({
      applied: true,
      modifiedDiskPaths: [],
      createdPaths: [],
      deletedPaths: [],
      renamedPaths: []
    }),
    restartSession: async () => ({ restartedSessions: [SESSION] }),
    statusList: async () => ({ sessions: [SESSION] }),
    readExternalDefinition: async (_route, params) => ({
      filePath: params.filePath,
      content: '',
      isBinary: false,
      readOnly: true as const
    }),
    ensureEventStream: async () => undefined,
    disconnectEventStream: () => {},
    subscribeEvents: noopUnsub,
    onDiagnostics: noopUnsub,
    onSessionStatus: noopUnsub,
    onProgress: noopUnsub,
    onCapabilitiesChanged: noopUnsub,
    onRefresh: noopUnsub,
    onLogMessage: noopUnsub,
    getSessionsForScope: () => [SESSION],
    subscribeSessions: noopUnsub,
    dispose: () => {}
  })
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForSemanticTokens(frame: HTMLElement): Promise<void> {
  const deadline = Date.now() + 6000
  while (Date.now() < deadline) {
    const lines = frame.querySelector('.view-lines')
    if (lines?.querySelector('.mtks')) {
      await wait(150)
      return
    }
    await wait(50)
  }
}

function SemanticEditorView(): React.JSX.Element {
  return (
    <div className="h-[420px] w-full overflow-hidden border border-border bg-editor-surface">
      <MonacoEditor
        fileId={openFile.id}
        filePath={openFile.filePath}
        viewStateKey={`fixture:${openFile.id}`}
        relativePath={openFile.relativePath}
        content={PYTHON_SAMPLE}
        language="python"
        worktreeId={worktree.id}
        onContentChange={() => {}}
        onSave={() => {}}
      />
    </div>
  )
}

const baseStore = {
  settings: getDefaultSettings('/home/fixture'),
  repos: [repo],
  worktreesByRepo: { [repo.id]: [worktree] },
  activeTabType: 'editor' as const,
  activeWorktreeId: worktree.id,
  openFiles: [openFile],
  activeFileId: openFile.id
}

export const builtInSemanticTokens = defineFixture({
  width: 900,
  store: baseStore,
  setup: () => {
    useCodeEditorThemeStore.setState({ monaco: null, override: null })
    setMonacoLspCapabilityRegistryForTesting(
      new MonacoLspCapabilityRegistry({ client: createSemanticClient() })
    )
  },
  render: () => <SemanticEditorView />,
  interact: async (frame) => {
    const isDark =
      document.documentElement.classList.contains('dark') || frame.closest('.dark') !== null
    monaco.editor.setTheme(isDark ? 'vs-dark' : 'vs')
    await wait(400)
    await waitForSemanticTokens(frame)
  }
})

export const matchTerminalTokyoNight = defineFixture({
  width: 900,
  store: {
    ...baseStore,
    settings: {
      ...baseStore.settings,
      theme: 'dark',
      pluginAppThemeDark: MATCH_TERMINAL_APP_THEME,
      terminalThemeDark: 'Tokyo Night'
    }
  },
  setup: () => {
    const appTheme = synthesizeTerminalAppTheme(
      {
        theme: 'dark',
        terminalThemeDark: 'Tokyo Night',
        terminalThemeLight: 'Builtin Tango Light',
        terminalUseSeparateLightTheme: false,
        terminalCustomThemes: [],
        terminalPluginPalettes: [],
        pluginSystemEnabled: false,
        disabledPlugins: [],
        terminalColorOverrides: {},
        terminalColorOverridesLight: {}
      },
      true,
      browserColorProbe
    )
    const derived = appTheme
      ? derivePluginMonacoTheme({
          base: appTheme.base,
          read: (token) => appTheme.tokens[token] ?? '',
          painted: appTheme.tokens,
          probe: browserColorProbe,
          tokenColors: appTheme.tokenColors
        })
      : null
    if (derived) {
      monaco.editor.defineTheme(derived.name, derived.data)
    }
    useCodeEditorThemeStore.setState({ monaco: derived, override: null })
    setMonacoLspCapabilityRegistryForTesting(
      new MonacoLspCapabilityRegistry({ client: createSemanticClient() })
    )
  },
  render: () => <SemanticEditorView />,
  interact: async (frame) => {
    await waitForSemanticTokens(frame)
  }
})
