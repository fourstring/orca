import { withFixtureLspDocuments } from '@/lib/editor/lsp/monaco-bridge/lsp-document-sync-fixture'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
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
import { EditorLspStatusIndicator } from '../lsp-status/EditorLspStatusIndicator'
import MonacoEditor from './MonacoEditor'

const ROOT = '/Users/dev/py-analytics'
const FILE_PATH = `${ROOT}/src/metrics.py`
const DOC_URI = `file://${FILE_PATH}`
const repo = { ...makeRepo(), path: ROOT, displayName: 'py-analytics' }
const worktree = makeWorktree('wt-py-lsp', 'py-analytics', { path: ROOT, isMainWorktree: true })

const PYTHON_CODE = [
  'import os',
  'from statistics import mean',
  '',
  'def score_metrics(values: list[float], threshold: float):',
  '    avg = mean(values)',
  '    return avg - threshold',
  '',
  '',
  'samples = [0.84, 0.91, 0.78]',
  'delta = score_metrics(samples, "0.75")',
  'print(f"delta={delta:.2f}")'
].join('\n')

const openFile: OpenFile = {
  id: FILE_PATH,
  filePath: FILE_PATH,
  relativePath: 'src/metrics.py',
  worktreeId: worktree.id,
  language: 'python',
  isDirty: false,
  mode: 'edit'
}

const fixtureStore = {
  settings: getDefaultSettings('/home/fixture'),
  repos: [repo],
  worktreesByRepo: { [repo.id]: [worktree] },
  activeTabType: 'editor' as const,
  activeWorktreeId: worktree.id,
  openFiles: [openFile],
  activeFileId: openFile.id
}

const BASEDPYRIGHT_SESSION: LspSessionStatusSnapshot = {
  sessionKey: `local|${ROOT}|basedpyright`,
  serverId: 'basedpyright',
  displayName: 'BasedPyright',
  languageIds: ['python'],
  state: 'ready',
  projectRoot: ROOT,
  executionHostId: LOCAL_EXECUTION_HOST_ID,
  activeToolchainLabel: 'Python (.venv)',
  activeToolchainPath: `${ROOT}/.venv/bin/python`,
  trustedWorkspace: true,
  capabilities: {
    hoverProvider: true,
    inlayHintProvider: true,
    definitionProvider: true,
    completionProvider: { triggerCharacters: ['.'], resolveProvider: false },
    semanticTokensProvider: {
      legend: {
        tokenTypes: ['function', 'parameter', 'variable', 'class'],
        tokenModifiers: []
      },
      full: true
    }
  }
}

const RUFF_SESSION: LspSessionStatusSnapshot = {
  sessionKey: `local|${ROOT}|ruff`,
  serverId: 'ruff',
  displayName: 'Ruff',
  languageIds: ['python'],
  state: 'ready',
  projectRoot: ROOT,
  executionHostId: LOCAL_EXECUTION_HOST_ID,
  activeToolchainLabel: 'Ruff 0.9.4',
  activeToolchainPath: `${ROOT}/.venv/bin/ruff`,
  trustedWorkspace: true,
  capabilities: {
    codeActionProvider: {
      codeActionKinds: ['quickfix', 'source.fixAll.ruff', 'source.organizeImports.ruff']
    }
  }
}

const SESSIONS: LspSessionStatusSnapshot[] = [BASEDPYRIGHT_SESSION, RUFF_SESSION]

const BASEDPYRIGHT_DIAGNOSTICS: LspDiagnostic[] = [
  {
    range: { start: { line: 9, character: 31 }, end: { line: 9, character: 37 } },
    severity: 1,
    code: 'reportArgumentType',
    source: 'basedpyright',
    message:
      'Argument of type "Literal[\'0.75\']" cannot be assigned to parameter "threshold" of type "float"'
  }
]

const RUFF_DIAGNOSTICS: LspDiagnostic[] = [
  {
    range: { start: { line: 0, character: 7 }, end: { line: 0, character: 9 } },
    severity: 2,
    code: 'F401',
    source: 'Ruff',
    tags: [1],
    message: '`os` imported but unused'
  }
]

function createPythonFixtureLspClient(): LspRuntimeClient {
  const eventListeners = new Set<LspEventListener>()
  const sessionListeners = new Set<() => void>()
  const emitPush = (event: LspServerPushEvent): void => {
    for (const listener of Array.from(eventListeners)) {
      listener(event, LOCAL_LSP_HOST_ROUTE)
    }
  }
  const subscribeMatching = <TEvent extends LspServerPushEvent>(
    guard: (event: LspServerPushEvent) => event is TEvent,
    listener: LspEventListener<TEvent>
  ) => {
    const wrapped: LspEventListener = (event, route) => {
      if (guard(event)) {
        listener(event, route)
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
            serverId: 'basedpyright',
            sessionKey: BASEDPYRIGHT_SESSION.sessionKey,
            result: [
              {
                position: { line: 3, character: 56 },
                kind: 1,
                paddingLeft: true,
                label: '-> float'
              },
              { position: { line: 4, character: 7 }, kind: 1, label: ': float' },
              {
                position: { line: 9, character: 31 },
                kind: 2,
                paddingRight: true,
                label: 'threshold='
              }
            ]
          }
        ]
      }
    }
    if (params.method === 'textDocument/codeAction') {
      return {
        responses: [
          {
            serverId: 'ruff',
            sessionKey: RUFF_SESSION.sessionKey,
            result: [
              {
                title: 'Ruff (F401): Remove unused import: `os`',
                kind: 'quickfix',
                isPreferred: true,
                diagnostics: RUFF_DIAGNOSTICS,
                edit: {
                  changes: {
                    [DOC_URI]: [
                      {
                        range: { start: { line: 0, character: 0 }, end: { line: 1, character: 0 } },
                        newText: ''
                      }
                    ]
                  }
                }
              },
              {
                title: 'Ruff: Organize imports (source.organizeImports.ruff)',
                kind: 'source.organizeImports.ruff'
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
            serverId: 'basedpyright',
            sessionKey: BASEDPYRIGHT_SESSION.sessionKey,
            result: { resultId: 'py-sem-1', data: [3, 4, 13, 0, 0] }
          }
        ]
      }
    }
    return { responses: [] }
  }

  return withFixtureLspDocuments({
    ensureSession: async () => ({ sessions: SESSIONS }),
    syncDocument: async (_route, params) => {
      if (params.syncKind === 'open' || params.syncKind === 'change') {
        queueMicrotask(() => {
          for (const [session, diagnostics] of [
            [BASEDPYRIGHT_SESSION, BASEDPYRIGHT_DIAGNOSTICS],
            [RUFF_SESSION, RUFF_DIAGNOSTICS]
          ] as const) {
            emitPush({
              type: 'diagnostics',
              sessionKey: session.sessionKey,
              serverId: session.serverId,
              filePath: params.filePath,
              documentUri: params.documentUri,
              version: params.version,
              diagnostics: [...diagnostics]
            })
          }
        })
      }
      return { syncedSessions: SESSIONS.map((s) => s.sessionKey) }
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
    restartSession: async () => ({ restartedSessions: SESSIONS }),
    statusList: async () => ({ sessions: SESSIONS }),
    readExternalDefinition: async (_route, params) => ({
      filePath: params.filePath,
      content: '',
      isBinary: false,
      readOnly: true as const
    }),
    ensureEventStream: async () => undefined,
    disconnectEventStream: () => {},
    subscribeEvents: (l) => (eventListeners.add(l), () => void eventListeners.delete(l)),
    onDiagnostics: (l) => subscribeMatching((e) => e.type === 'diagnostics', l),
    onSessionStatus: (l) => subscribeMatching((e) => e.type === 'sessionStatus', l),
    onProgress: (l) => subscribeMatching((e) => e.type === 'progress', l),
    onCapabilitiesChanged: (l) => subscribeMatching((e) => e.type === 'capabilitiesChanged', l),
    onRefresh: (l) => subscribeMatching((e) => e.type === 'refresh', l),
    onLogMessage: (l) => subscribeMatching((e) => e.type === 'logMessage', l),
    getSessionsForScope: () => SESSIONS,
    subscribeSessions: (l) => (sessionListeners.add(l), () => void sessionListeners.delete(l)),
    dispose: () => (eventListeners.clear(), sessionListeners.clear())
  })
}

let activeFixtureClient: LspRuntimeClient

function setupPythonFixture(): void {
  activeFixtureClient = createPythonFixtureLspClient()
  setMonacoLspCapabilityRegistryForTesting(
    new MonacoLspCapabilityRegistry({ client: activeFixtureClient })
  )
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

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

async function waitForEditorReady(frame: HTMLElement) {
  await waitUntil(() => Boolean(frame.querySelector('.view-lines')), 5000)
  await waitUntil(
    () =>
      Boolean(frame.querySelector('.squiggly-error')) &&
      Boolean(frame.querySelector('.squiggly-warning')),
    5000
  )
  await waitUntil(
    () => (frame.querySelector('.view-lines')?.textContent ?? '').includes('-> float'),
    5000
  )
  const editor = monaco.editor.getEditors().find((candidate) => {
    const node = candidate.getDomNode()
    return node !== null && frame.contains(node)
  })
  if (editor) {
    const isDark =
      document.documentElement.classList.contains('dark') || frame.closest('.dark') !== null
    monaco.editor.setTheme(isDark ? 'vs-dark' : 'vs')
  }
  return editor ?? null
}

function PythonMultiLspShell(): React.JSX.Element {
  return (
    <div className="flex h-[380px] w-full flex-col overflow-hidden border border-border bg-editor-surface">
      <div className="min-h-0 flex-1">
        <MonacoEditor
          fileId={openFile.id}
          filePath={openFile.filePath}
          viewStateKey={`fixture:${openFile.id}`}
          relativePath={openFile.relativePath}
          content={PYTHON_CODE}
          language="python"
          worktreeId={worktree.id}
          onContentChange={() => {}}
          onSave={() => {}}
        />
      </div>
      <div className="flex h-6 shrink-0 items-center justify-between border-t border-border bg-card px-3 text-2xs text-muted-foreground">
        <span className="font-mono">src/metrics.py</span>
        <EditorLspStatusIndicator client={activeFixtureClient} />
      </div>
    </div>
  )
}

export const diagnosticsInlayAndQuickFix = defineFixture({
  width: 960,
  store: fixtureStore,
  setup: setupPythonFixture,
  render: () => <PythonMultiLspShell />,
  interact: async (frame) => {
    const editor = await waitForEditorReady(frame)
    if (editor) {
      editor.setPosition({ lineNumber: 1, column: 8 })
      editor.focus()
      await editor.getAction('editor.action.quickFix')?.run()
      await waitUntil(() => Boolean(document.querySelector('.action-widget .action-item')), 4000)
      await wait(150)
    }
  }
})

export const statusPopoverWithVenv = defineFixture({
  width: 960,
  store: fixtureStore,
  setup: setupPythonFixture,
  render: () => <PythonMultiLspShell />,
  interact: async (frame) => {
    await waitForEditorReady(frame)
    const trigger = frame.querySelector<HTMLButtonElement>('[data-lsp-status-trigger]')
    if (!trigger) {
      throw new Error('Expected EditorLspStatusIndicator trigger button')
    }
    trigger.click()
    await waitUntil(() => Boolean(document.querySelector('[data-lsp-restart-all]')), 3000)
    await wait(150)
  }
})
