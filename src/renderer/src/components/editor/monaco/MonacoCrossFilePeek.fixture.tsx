import { getDefaultSettings } from '../../../../../shared/orca-profiles/constants'
import type {
  LspRequestParams,
  LspRequestResult,
  LspServerPushEvent,
  LspSessionStatusSnapshot
} from '../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { defineFixture } from '../../../component-fixtures/component-fixture'
import { makeRepo, makeWorktree } from '../../worktree-jump/worktree-jump-palette-test-fixtures'
import type { LspEventListener, LspRuntimeClient } from '@/runtime/lsp/lsp-runtime-client'
import { monaco } from '@/lib/editor/monaco/monaco-setup'
import {
  getMonacoLspCapabilityRegistry,
  MonacoLspCapabilityRegistry,
  setMonacoLspCapabilityRegistryForTesting
} from '@/lib/editor/lsp/monaco-bridge/monaco-lsp-capability-registry'
import { installOrcaCodeEditorOpener } from '@/lib/editor/lsp/workbench/orca-code-editor-opener'
import {
  installOrcaPeekModelReferenceService,
  setOrcaPeekModelTextLoaderForTesting
} from '@/lib/editor/lsp/workbench/orca-peek-model-reference-service'
import { lspUriToFilePath } from '@/lib/editor/lsp/monaco-bridge/lsp-monaco-protocol-codec'
import MonacoEditor from './MonacoEditor'

const ROOT = '/Users/dev/orca-cross-file-demo'
const MAIN_FILE_PATH = `${ROOT}/src/client.ts`
const MAIN_DOC_URI = `file://${MAIN_FILE_PATH}`
const UNOPENED_TYPES_PATH = `${ROOT}/src/types.d.ts`
const UNOPENED_TYPES_URI = `file://${UNOPENED_TYPES_PATH}`

const repo = { ...makeRepo(), path: ROOT, displayName: 'orca-cross-file-demo' }
const worktree = makeWorktree('wt-lsp-peek', 'orca-cross-file-demo', {
  path: ROOT,
  isMainWorktree: true
})

const MAIN_SOURCE = [
  'import type { SessionBudget } from "./types"',
  '',
  'export function formatBudget(budget: SessionBudget): string {',
  '  const spent = (budget.usedCents / 100).toFixed(2)',
  '  const limit = (budget.limitCents / 100).toFixed(2)',
  '  return `${budget.currency} ${spent} / ${limit}`',
  '}',
  '',
  'export const currentBudget: SessionBudget = {',
  '  currency: "USD",',
  '  usedCents: 1450,',
  '  limitCents: 5000',
  '}'
].join('\n')

const UNOPENED_TYPES_SOURCE = [
  '/** Shared budget contract defined in unopened types.d.ts */',
  'export interface SessionBudget {',
  '  readonly currency: "USD" | "EUR" | "JPY"',
  '  readonly usedCents: number',
  '  readonly limitCents: number',
  '  readonly alertThresholdRatio?: number',
  '}',
  '',
  'export declare function evaluateBudget(input: SessionBudget): "ok" | "warning" | "exceeded"'
].join('\n')

const openFile: OpenFile = {
  id: MAIN_FILE_PATH,
  filePath: MAIN_FILE_PATH,
  relativePath: 'src/client.ts',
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
    definitionProvider: true,
    referencesProvider: true
  }
}

function createCrossFileLspClient(): LspRuntimeClient {
  const sessions: LspSessionStatusSnapshot[] = [DEMO_SESSION]
  const eventListeners = new Set<LspEventListener>()
  const sessionListeners = new Set<() => void>()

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
    if (params.method === 'textDocument/definition') {
      return {
        responses: [
          {
            serverId: 'vtsls',
            sessionKey: DEMO_SESSION.sessionKey,
            result: [
              {
                uri: UNOPENED_TYPES_URI,
                range: { start: { line: 1, character: 17 }, end: { line: 1, character: 30 } }
              }
            ]
          }
        ]
      }
    }
    if (params.method === 'textDocument/references') {
      return {
        responses: [
          {
            serverId: 'vtsls',
            sessionKey: DEMO_SESSION.sessionKey,
            result: [
              {
                uri: UNOPENED_TYPES_URI,
                range: { start: { line: 1, character: 17 }, end: { line: 1, character: 30 } }
              },
              {
                uri: UNOPENED_TYPES_URI,
                range: { start: { line: 8, character: 46 }, end: { line: 8, character: 59 } }
              },
              {
                uri: MAIN_DOC_URI,
                range: { start: { line: 2, character: 37 }, end: { line: 2, character: 50 } }
              },
              {
                uri: MAIN_DOC_URI,
                range: { start: { line: 8, character: 28 }, end: { line: 8, character: 41 } }
              }
            ]
          }
        ]
      }
    }
    return { responses: [] }
  }

  return {
    ensureSession: async () => ({ sessions }),
    syncDocument: async () => ({ syncedSessions: [DEMO_SESSION.sessionKey] }),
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
      content: UNOPENED_TYPES_SOURCE,
      isBinary: false,
      readOnly: true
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

function setupCrossFilePeekFixture(): void {
  // Ensure the target types.d.ts model is NOT pre-created so Peek must load it via OrcaPeekModelReferenceService.
  const staleTypesModel = monaco.editor.getModel(monaco.Uri.parse(UNOPENED_TYPES_URI))
  staleTypesModel?.dispose()

  installOrcaCodeEditorOpener(monaco)
  installOrcaPeekModelReferenceService(monaco)
  setOrcaPeekModelTextLoaderForTesting(async (resource) => {
    const filePath = lspUriToFilePath(resource.toString())
    if (filePath.endsWith('types.d.ts')) {
      return {
        text: UNOPENED_TYPES_SOURCE,
        languageId: 'typescript',
        readOnly: true
      }
    }
    throw new Error(`Unexpected unopened file request in fixture: ${filePath}`)
  })

  const client = createCrossFileLspClient()
  setMonacoLspCapabilityRegistryForTesting(new MonacoLspCapabilityRegistry({ client }))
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

function CrossFilePeekFixtureView(): React.JSX.Element {
  return (
    <div className="h-[460px] w-full bg-editor-surface">
      <MonacoEditor
        fileId={openFile.id}
        filePath={openFile.filePath}
        viewStateKey={`fixture:${openFile.id}`}
        relativePath={openFile.relativePath}
        content={MAIN_SOURCE}
        language="typescript"
        worktreeId={worktree.id}
        onContentChange={() => {}}
        onSave={() => {}}
      />
    </div>
  )
}

export const peekUnopenedTypesFile = defineFixture({
  width: 980,
  store: fixtureStore,
  setup: setupCrossFilePeekFixture,
  render: () => <CrossFilePeekFixtureView />,
  interact: async (frame) => {
    await waitUntil(() => frame.querySelector('.view-lines') !== null, 5000)

    const activeEditor = monaco.editor.getEditors().find((candidate) => {
      const node = candidate.getDomNode()
      return node !== null && frame.contains(node)
    })
    if (!activeEditor) {
      throw new Error('Expected Monaco editor to mount inside fixture frame')
    }

    const isDark =
      document.documentElement.classList.contains('dark') || frame.closest('.dark') !== null
    monaco.editor.setTheme(isDark ? 'vs-dark' : 'vs')

    // Wait until useMonacoLspAttachment has registered the model context and ReferenceProvider.
    const lspReady = await waitUntil(() => {
      const model = activeEditor.getModel()
      return (
        model !== null && getMonacoLspCapabilityRegistry().resolveModelLspContext(model) !== null
      )
    }, 5000)
    if (!lspReady) {
      throw new Error('LSP model context did not attach to fixture editor')
    }

    // Place cursor on `SessionBudget` in `formatBudget(budget: SessionBudget)` and trigger Peek References.
    activeEditor.setPosition({ lineNumber: 3, column: 42 })
    activeEditor.focus()
    activeEditor.trigger('fixture', 'editor.action.referenceSearch.trigger', undefined)

    // Wait for Monaco's inline ReferenceWidget to open and resolve the unopened types.d.ts file.
    const peekOpened = await waitUntil(
      () => frame.querySelector('.reference-zone-widget .preview.inline .view-lines') !== null,
      5000
    )
    if (!peekOpened) {
      const hasZone = frame.querySelector('.reference-zone-widget') !== null
      const hasPeek = frame.querySelector('.peekview-widget') !== null
      const hasDocZone = document.querySelector('.reference-zone-widget') !== null
      const msg = frame.querySelector('.monaco-editor-overlaymessage')?.textContent ?? ''
      throw new Error(
        `Monaco Peek ReferenceWidget did not open (hasZone=${hasZone}, hasPeek=${hasPeek}, hasDocZone=${hasDocZone}, msg=${JSON.stringify(msg)})`
      )
    }

    // Monaco renders spaces in `.view-lines` as NBSP (\u00a0); normalize before checking preview text.
    const readPreviewText = (): string =>
      (
        frame.querySelector('.reference-zone-widget .preview.inline .view-lines')?.textContent ?? ''
      ).replace(/\u00a0/g, ' ')

    const previewHasUnopenedTypes = (): boolean =>
      readPreviewText().includes('export interface SessionBudget')

    // Wait for the reference tree rows to render so we can select the unopened `types.d.ts` reference.
    await waitUntil(
      () => frame.querySelectorAll('.reference-zone-widget .ref-tree .monaco-list-row').length >= 2,
      5000
    )

    if (!previewHasUnopenedTypes()) {
      const findRow = (predicate: (text: string) => boolean): HTMLElement | undefined =>
        Array.from(
          frame.querySelectorAll<HTMLElement>('.reference-zone-widget .ref-tree .monaco-list-row')
        ).find((row) => predicate((row.textContent ?? '').replace(/\u00a0/g, ' ')))

      // Expand the collapsed `types.d.ts` file group so Monaco resolves unopened `types.d.ts` via OrcaPeekModelReferenceService.
      const typesGroupRow = findRow((text) => text.includes('types.d.ts'))
      if (typesGroupRow) {
        const twistie = typesGroupRow.querySelector<HTMLElement>('.monaco-tl-twistie')
        ;(twistie ?? typesGroupRow).dispatchEvent(
          new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })
        )
        ;(twistie ?? typesGroupRow).click()
      }

      // Wait for the unopened file's preview lines to resolve and render as child rows in the tree.
      await waitUntil(
        () =>
          findRow(
            (text) => text.includes('SessionBudget {') || text.includes('interface SessionBudget')
          ) !== undefined,
        5000
      )

      const typesRefRow = findRow(
        (text) => text.includes('SessionBudget {') || text.includes('interface SessionBudget')
      )
      if (typesRefRow) {
        typesRefRow.dispatchEvent(
          new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 })
        )
        typesRefRow.click()
      }
    }

    const loadedUnopenedPreview = await waitUntil(previewHasUnopenedTypes, 5000)
    if (!loadedUnopenedPreview) {
      const treeSnapshot = Array.from(
        frame.querySelectorAll<HTMLElement>('.reference-zone-widget .ref-tree .monaco-list-row')
      ).map((row) => (row.textContent ?? '').replace(/\u00a0/g, ' ').trim())
      throw new Error(
        `Peek preview did not render code lines from unopened types.d.ts. preview=${JSON.stringify(readPreviewText().slice(0, 200))} tree=${JSON.stringify(treeSnapshot)}`
      )
    }
    await wait(150)
  }
})
