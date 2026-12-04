import { getDefaultSettings } from '../../../../../shared/orca-profiles/constants'
import type {
  LspDiagnostic,
  LspRequestParams,
  LspRequestResult,
  LspServerPushEvent,
  LspSessionStatusSnapshot
} from '../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { defineFixture } from '../../../component-fixtures/component-fixture'
import { makeRepo, makeWorktree } from '../../worktree-jump/worktree-jump-palette-test-fixtures'
import {
  LOCAL_LSP_HOST_ROUTE,
  type LspEventListener,
  type LspRuntimeClient
} from '@/runtime/lsp/lsp-runtime-client'
import { monaco } from '@/lib/editor/monaco/monaco-setup'
import {
  MonacoLspCapabilityRegistry,
  setMonacoLspCapabilityRegistryForTesting
} from '@/lib/editor/lsp/monaco-bridge/monaco-lsp-capability-registry'
import MonacoEditor from './MonacoEditor'

const ROOT = '/Users/dev/orca-demo'
const FILE_PATH = `${ROOT}/src/budget.ts`
const DOC_URI = `file://${FILE_PATH}`
const repo = { ...makeRepo(), path: ROOT, displayName: 'orca-demo' }
const worktree = makeWorktree('wt-lsp-demo', 'orca-demo', { path: ROOT, isMainWorktree: true })

const SAMPLE_CODE = [
  'interface BudgetEntry { label: string; cents: number }',
  'interface BudgetSummary { total: number; currency: string }',
  '',
  'function calculateBudget(entries: BudgetEntry[], currency: string) {',
  '  const legacyFallback = 42',
  '  const total = entries.reduce((sum, item) => sum + item.cents, 0)',
  '  return { total, currency }',
  '}',
  '',
  'const entries: BudgetEntry[] = [{ label: "compute", cents: 1200 }]',
  'export const report = calculateBudget(entries, 999)'
].join('\n')

const openFile: OpenFile = {
  id: FILE_PATH,
  filePath: FILE_PATH,
  relativePath: 'src/budget.ts',
  worktreeId: worktree.id,
  language: 'typescript',
  isDirty: false,
  mode: 'edit'
}

const fixtureStore = {
  settings: getDefaultSettings('/home/fixture'),
  repos: [repo],
  worktreesByRepo: { [repo.id]: [worktree] },
  activeWorktreeId: worktree.id,
  openFiles: [openFile],
  activeFileId: openFile.id
}

const DEMO_SESSION: LspSessionStatusSnapshot = {
  sessionKey: `local|${ROOT}|vtsls`,
  serverId: 'vtsls',
  displayName: 'TypeScript (vtsls)',
  languageIds: ['typescript'],
  state: 'ready',
  projectRoot: ROOT,
  executionHostId: 'local',
  trustedWorkspace: true,
  capabilities: {
    hoverProvider: true,
    inlayHintProvider: true,
    definitionProvider: true,
    completionProvider: { triggerCharacters: ['.'], resolveProvider: false },
    codeActionProvider: { codeActionKinds: ['quickfix'] },
    semanticTokensProvider: {
      legend: {
        tokenTypes: ['function', 'parameter', 'variable', 'interface'],
        tokenModifiers: []
      },
      full: true
    }
  }
}

const DEMO_DIAGNOSTICS: LspDiagnostic[] = [
  {
    range: { start: { line: 4, character: 8 }, end: { line: 4, character: 22 } },
    severity: 2,
    code: '6133',
    source: 'ts',
    tags: [1],
    message: "'legacyFallback' is declared but its value is never read."
  },
  {
    range: { start: { line: 10, character: 47 }, end: { line: 10, character: 50 } },
    severity: 1,
    code: '2345',
    source: 'ts',
    message: "Argument of type 'number' is not assignable to parameter of type 'string'."
  }
]

function createFixtureLspClient(): LspRuntimeClient {
  const sessions: LspSessionStatusSnapshot[] = [DEMO_SESSION]
  const eventListeners = new Set<LspEventListener>()
  const sessionListeners = new Set<() => void>()

  const emitPush = (event: LspServerPushEvent): void => {
    for (const listener of Array.from(eventListeners)) {
      listener(event, LOCAL_LSP_HOST_ROUTE)
    }
  }

  const subscribeTyped = <TType extends LspServerPushEvent['type']>(
    type: TType,
    listener: LspEventListener<Extract<LspServerPushEvent, { type: TType }>>
  ) => {
    const wrapped: LspEventListener = (event, route) => {
      if (event.type === type) {
        listener(event as Extract<LspServerPushEvent, { type: TType }>, route)
      }
    }
    eventListeners.add(wrapped)
    return () => {
      eventListeners.delete(wrapped)
    }
  }

  const handleRequest = (params: LspRequestParams): LspRequestResult => {
    if (params.method === 'textDocument/inlayHint') {
      return {
        responses: [
          {
            serverId: 'vtsls',
            sessionKey: DEMO_SESSION.sessionKey,
            result: [
              {
                position: { line: 3, character: 66 },
                kind: 1,
                paddingLeft: true,
                label: [
                  {
                    value: ': BudgetSummary',
                    location: {
                      uri: DOC_URI,
                      range: { start: { line: 1, character: 10 }, end: { line: 1, character: 23 } }
                    }
                  }
                ]
              },
              {
                position: { line: 10, character: 38 },
                kind: 2,
                paddingRight: true,
                label: 'entries:'
              },
              {
                position: { line: 10, character: 47 },
                kind: 2,
                paddingRight: true,
                label: 'currency:'
              }
            ]
          }
        ]
      }
    }
    if (params.method === 'textDocument/hover') {
      return {
        responses: [
          {
            serverId: 'vtsls',
            sessionKey: DEMO_SESSION.sessionKey,
            result: {
              range: { start: { line: 10, character: 22 }, end: { line: 10, character: 37 } },
              contents: {
                kind: 'markdown',
                value: [
                  '```ts',
                  'function calculateBudget(entries: BudgetEntry[], currency: string): BudgetSummary',
                  '```',
                  '',
                  'Aggregates line-item budgets in cents and tags the target currency.'
                ].join('\n')
              }
            }
          }
        ]
      }
    }
    if (params.method === 'textDocument/semanticTokens/full') {
      return {
        responses: [
          {
            serverId: 'vtsls',
            sessionKey: DEMO_SESSION.sessionKey,
            result: { resultId: 'fixture-sem-1', data: [3, 9, 15, 0, 0] }
          }
        ]
      }
    }
    return { responses: [] }
  }

  return {
    ensureSession: async () => ({ sessions }),
    syncDocument: async (_route, params) => {
      if (params.syncKind === 'open' || params.syncKind === 'change') {
        queueMicrotask(() => {
          emitPush({
            type: 'diagnostics',
            sessionKey: DEMO_SESSION.sessionKey,
            serverId: 'vtsls',
            filePath: params.filePath,
            documentUri: params.documentUri,
            version: params.version,
            diagnostics: DEMO_DIAGNOSTICS
          })
        })
      }
      return { syncedSessions: [DEMO_SESSION.sessionKey] }
    },
    request: async (_route, params) => handleRequest(params),
    notify: async () => ({ deliveredSessions: [] }),
    applyWorkspaceEdit: async () => ({
      applied: true,
      modifiedDiskPaths: [],
      createdPaths: [],
      deletedPaths: [],
      renamedPaths: []
    }),
    restartSession: async () => ({ restartedSessions: sessions }),
    statusList: async () => ({ sessions }),
    readExternalDefinition: async (_route, params) => ({
      filePath: params.filePath,
      content: '',
      isBinary: false,
      readOnly: true as const
    }),
    trackOpenDocument: () => {},
    untrackOpenDocument: () => {},
    getTrackedOpenDocuments: () => [],
    ensureEventStream: async () => undefined,
    disconnectEventStream: () => {},
    subscribeEvents: (listener) => {
      eventListeners.add(listener)
      return () => {
        eventListeners.delete(listener)
      }
    },
    onDiagnostics: (listener) => subscribeTyped('diagnostics', listener),
    onSessionStatus: (listener) => subscribeTyped('sessionStatus', listener),
    onProgress: (listener) => subscribeTyped('progress', listener),
    onCapabilitiesChanged: (listener) => subscribeTyped('capabilitiesChanged', listener),
    onRefresh: (listener) => subscribeTyped('refresh', listener),
    onLogMessage: (listener) => subscribeTyped('logMessage', listener),
    getSessionsForScope: () => sessions,
    subscribeSessions: (listener) => {
      sessionListeners.add(listener)
      return () => {
        sessionListeners.delete(listener)
      }
    },
    dispose: () => {
      eventListeners.clear()
      sessionListeners.clear()
    }
  }
}

function setupFixtureRegistry(): void {
  const client = createFixtureLspClient()
  setMonacoLspCapabilityRegistryForTesting(new MonacoLspCapabilityRegistry({ client }))
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function waitForSelector(
  root: ParentNode,
  selector: string,
  timeoutMs = 5000
): Promise<HTMLElement | null> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const match = root.querySelector<HTMLElement>(selector)
    if (match) {
      return match
    }
    await wait(50)
  }
  return null
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) {
      return true
    }
    await wait(50)
  }
  return false
}

function LspBridgeFixtureView(): React.JSX.Element {
  return (
    <div className="h-[360px] w-full bg-editor-surface">
      <MonacoEditor
        fileId={openFile.id}
        filePath={openFile.filePath}
        viewStateKey={`fixture:${openFile.id}`}
        relativePath={openFile.relativePath}
        content={SAMPLE_CODE}
        language="typescript"
        worktreeId={worktree.id}
        onContentChange={() => {}}
        onSave={() => {}}
      />
    </div>
  )
}

export const diagnosticsInlayAndHover = defineFixture({
  width: 960,
  store: fixtureStore,
  setup: setupFixtureRegistry,
  render: () => <LspBridgeFixtureView />,
  interact: async (frame) => {
    await waitForSelector(frame, '.view-lines')
    await waitForSelector(frame, '.squiggly-error')
    // Ensure Monaco inlay hints finish painting before capturing (BudgetSummary return hint only exists via LSP).
    await waitUntil(
      () => (frame.querySelector('.view-lines')?.textContent ?? '').includes(': BudgetSummary'),
      5000
    )

    const activeEditor = monaco.editor.getEditors().find((candidate) => {
      const node = candidate.getDomNode()
      return node !== null && frame.contains(node)
    })
    if (activeEditor) {
      // Honor fixture dark/light container theme immediately so both theme shots match.
      const isDark =
        document.documentElement.classList.contains('dark') || frame.closest('.dark') !== null
      monaco.editor.setTheme(isDark ? 'vs-dark' : 'vs')
      activeEditor.setPosition({ lineNumber: 11, column: 28 })
      activeEditor.focus()
      await activeEditor.getAction('editor.action.showHover')?.run()
      await waitUntil(() => {
        const hover = document.querySelector<HTMLElement>('.monaco-hover')
        return (
          hover !== null &&
          !hover.classList.contains('hidden') &&
          hover.getBoundingClientRect().height > 10
        )
      }, 3000)
      await wait(150)
    }
  }
})
