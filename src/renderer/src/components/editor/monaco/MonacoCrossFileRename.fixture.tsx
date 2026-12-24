import React, { useSyncExternalStore } from 'react'
import { withFixtureLspDocuments } from '@/lib/editor/lsp/monaco-bridge/lsp-document-sync-fixture'
import type {
  LspApplyWorkspaceEditParams,
  LspRequestParams,
  LspRequestResult,
  LspSessionStatusSnapshot
} from '../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { defineFixture } from '../../../component-fixtures/component-fixture'
import { Badge } from '../../ui/badge'
import { makeRepo, makeWorktree } from '../../worktree-jump/worktree-jump-palette-test-fixtures'
import { editorTabModelUri } from '../save/queue/editor-code-view-tab'
import {
  LOCAL_LSP_HOST_ROUTE,
  type LspEventListener,
  type LspRuntimeClient
} from '@/runtime/lsp/lsp-runtime-client'
import { useAppStore } from '@/store/index'
import { useAppStoreEntry, useAppStoreKey } from '@/store/use-app-store-keys'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { monaco } from '@/lib/editor/monaco/monaco-setup'
import {
  getMonacoLspCapabilityRegistry,
  MonacoLspCapabilityRegistry,
  setMonacoLspCapabilityRegistryForTesting
} from '@/lib/editor/lsp/monaco-bridge/monaco-lsp-capability-registry'
import { OrcaWorkspaceBulkEditService } from '@/lib/editor/lsp/workbench/orca-workspace-bulk-edit-service'
import MonacoEditor from './MonacoEditor'

const ROOT = '/Users/dev/orca-demo'
const PRIMARY_PATH = `${ROOT}/src/budget.ts`
const SECOND_OPEN_PATH = `${ROOT}/src/summary-panel.ts`
const UNOPENED_DISK_PATH = `${ROOT}/src/cli-report.ts`
const PRIMARY_URI = `file://${PRIMARY_PATH}`
const SECOND_OPEN_URI = `file://${SECOND_OPEN_PATH}`
const UNOPENED_DISK_URI = `file://${UNOPENED_DISK_PATH}`

const repo = { ...makeRepo(), path: ROOT, displayName: 'orca-demo' }
const worktree = makeWorktree('wt-lsp-rename', 'orca-demo', { path: ROOT, isMainWorktree: true })

const INITIAL_PRIMARY_CODE = [
  'export interface BudgetEntry { label: string; cents: number }',
  '',
  'export function calculateBudget(entries: BudgetEntry[]): number {',
  '  return entries.reduce((sum, entry) => sum + entry.cents, 0)',
  '}',
  '',
  'const sampleEntries: BudgetEntry[] = [{ label: "compute", cents: 2400 }]',
  'export const currentTotal = calculateBudget(sampleEntries)'
].join('\n')

const INITIAL_SECOND_OPEN_CODE = [
  'import { calculateBudget } from "./budget"',
  'export const summaryTotal = calculateBudget([])'
].join('\n')

const INITIAL_DISK_CODE =
  'import { calculateBudget } from "./budget"\nconsole.log(calculateBudget([]))\n'

function makeOpenTsFile(filePath: string, relativePath: string): OpenFile {
  return {
    id: filePath,
    filePath,
    relativePath,
    worktreeId: worktree.id,
    language: 'typescript',
    isDirty: false,
    mode: 'edit'
  }
}
const primaryOpenFile = makeOpenTsFile(PRIMARY_PATH, 'src/budget.ts')
const secondaryOpenFile = makeOpenTsFile(SECOND_OPEN_PATH, 'src/summary-panel.ts')
const fixtureStore = {
  repos: [repo],
  worktreesByRepo: { [repo.id]: [worktree] },
  activeWorktreeId: worktree.id,
  openFiles: [primaryOpenFile, secondaryOpenFile],
  activeFileId: primaryOpenFile.id
}

type DiskSimulationSnapshot = {
  diskContent: string
  appliedCalls: number
  lastSkippedOpenBuffers: string[]
}
let diskSnapshot: DiskSimulationSnapshot = {
  diskContent: INITIAL_DISK_CODE,
  appliedCalls: 0,
  lastSkippedOpenBuffers: []
}
const diskListeners = new Set<() => void>()
function updateDiskSnapshot(next: DiskSimulationSnapshot): void {
  diskSnapshot = next
  Array.from(diskListeners).forEach((listener) => listener())
}

const RENAME_SESSION: LspSessionStatusSnapshot = {
  sessionKey: `local|${ROOT}|vtsls`,
  serverId: 'vtsls',
  displayName: 'TypeScript (vtsls)',
  languageIds: ['typescript'],
  state: 'ready',
  projectRoot: ROOT,
  executionHostId: 'local',
  trustedWorkspace: true,
  capabilities: { renameProvider: { prepareProvider: true } }
}

const r = (sl: number, sc: number, el: number, ec: number) => ({
  start: { line: sl, character: sc },
  end: { line: el, character: ec }
})

function extractRenameTarget(rawParams: unknown): string {
  if (typeof rawParams === 'object' && rawParams !== null && 'newName' in rawParams) {
    return typeof rawParams.newName === 'string' ? rawParams.newName : 'computeFiscalTotal'
  }
  return 'computeFiscalTotal'
}

function handleRenameLspRequest(params: LspRequestParams): LspRequestResult {
  if (params.method === 'textDocument/prepareRename') {
    const result = { range: r(2, 16, 2, 31), placeholder: 'calculateBudget' }
    return { responses: [{ serverId: 'vtsls', sessionKey: RENAME_SESSION.sessionKey, result }] }
  }
  if (params.method !== 'textDocument/rename') {
    return { responses: [] }
  }
  const newName = extractRenameTarget(params.lspParams)
  const docEdit = (uri: string, ranges: ReturnType<typeof r>[]) => ({
    textDocument: { uri, version: null },
    edits: ranges.map((range) => ({ range, newText: newName }))
  })
  const result = {
    documentChanges: [
      docEdit(PRIMARY_URI, [r(2, 16, 2, 31), r(7, 28, 7, 43)]),
      docEdit(SECOND_OPEN_URI, [r(0, 9, 0, 24), r(1, 28, 1, 43)]),
      docEdit(UNOPENED_DISK_URI, [r(0, 9, 0, 24), r(1, 12, 1, 27)])
    ]
  }
  return { responses: [{ serverId: 'vtsls', sessionKey: RENAME_SESSION.sessionKey, result }] }
}

function createCrossFileRenameClient(): LspRuntimeClient {
  const sessions = [RENAME_SESSION]
  const eventListeners = new Set<LspEventListener>()
  const noopUnsub = () => () => {}
  const emptyDef = {
    filePath: '',
    content: '',
    isBinary: false,
    truncated: false,
    readOnly: true as const
  }
  return withFixtureLspDocuments({
    ensureSession: async () => ({ sessions }),
    syncDocument: async () => ({ syncedSessions: [RENAME_SESSION.sessionKey] }),
    request: async (_route, params) => handleRenameLspRequest(params),
    notify: async () => ({ deliveredSessions: [] }),
    applyWorkspaceEdit: async (_route, params: LspApplyWorkspaceEditParams) => {
      const nextIdent =
        JSON.stringify(params.edit).match(/"newText":"([^"]+)"/)?.[1] ?? 'computeFiscalTotal'
      updateDiskSnapshot({
        diskContent: INITIAL_DISK_CODE.replaceAll('calculateBudget', nextIdent),
        appliedCalls: diskSnapshot.appliedCalls + 1,
        lastSkippedOpenBuffers: [...(params.openBufferPaths ?? [])].sort()
      })
      return {
        applied: true,
        modifiedDiskPaths: [UNOPENED_DISK_PATH],
        createdPaths: [],
        deletedPaths: [],
        renamedPaths: []
      }
    },
    restartSession: async () => ({ restartedSessions: sessions }),
    statusList: async () => ({ sessions }),
    readExternalDefinition: async () => emptyDef,
    ensureEventStream: async () => undefined,
    disconnectEventStream: () => {},
    subscribeEvents: (listener) => (
      eventListeners.add(listener),
      () => void eventListeners.delete(listener)
    ),
    onDiagnostics: noopUnsub,
    onSessionStatus: noopUnsub,
    onProgress: noopUnsub,
    onCapabilitiesChanged: noopUnsub,
    onRefresh: noopUnsub,
    onLogMessage: noopUnsub,
    getSessionsForScope: () => sessions,
    subscribeSessions: noopUnsub,
    dispose: () => eventListeners.clear()
  })
}

let retainedSecondModel: ReturnType<typeof monaco.editor.createModel> | null = null
function setupCrossFileRenameFixture(): void {
  updateDiskSnapshot({
    diskContent: INITIAL_DISK_CODE,
    appliedCalls: 0,
    lastSkippedOpenBuffers: []
  })
  monaco.editor.getModels().forEach((existing) => existing.dispose())
  const registry = new MonacoLspCapabilityRegistry({ client: createCrossFileRenameClient() })
  registry.setWorkspaceEditApplier(new OrcaWorkspaceBulkEditService({ registry }).asApplier())
  setMonacoLspCapabilityRegistryForTesting(registry)

  const secondUri = monaco.Uri.parse(
    editorTabModelUri(useAppStore.getState(), secondaryOpenFile, monaco.Uri)
  )
  retainedSecondModel = monaco.editor.createModel(INITIAL_SECOND_OPEN_CODE, 'typescript', secondUri)
  getMonacoLspCapabilityRegistry().registerModelContext(secondUri.toString(), {
    route: LOCAL_LSP_HOST_ROUTE,
    worktree: `id:${worktree.id}`,
    filePath: SECOND_OPEN_PATH,
    languageId: 'typescript',
    documentUri: SECOND_OPEN_URI
  })
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(predicate: () => boolean, timeoutMs = 5000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) {
      return true
    }
    await wait(40)
  }
  return false
}

function CrossFileRenameFixtureView(): React.JSX.Element {
  const primaryDirty = useAppStoreKey(
    'openFiles',
    (files) => files.find((f) => f.id === PRIMARY_PATH)?.isDirty ?? false
  )
  const secondaryDirty = useAppStoreKey(
    'openFiles',
    (files) => files.find((f) => f.id === SECOND_OPEN_PATH)?.isDirty ?? false
  )
  const secondaryDraft = useAppStoreEntry('editorDrafts', SECOND_OPEN_PATH)
  const disk = useSyncExternalStore(
    (cb) => (diskListeners.add(cb), () => void diskListeners.delete(cb)),
    () => diskSnapshot
  )
  const secondLine =
    (secondaryDraft ?? retainedSecondModel?.getValue() ?? INITIAL_SECOND_OPEN_CODE).split(
      '\n'
    )[1] ?? ''

  return (
    <div className="flex w-full flex-col overflow-hidden rounded-xl border border-border bg-card text-foreground">
      <div className="flex items-center justify-between border-b border-border px-3 py-2">
        <div className="flex items-center gap-2 text-xs">
          <span className="font-mono text-foreground">src/budget.ts</span>
          <Badge variant={primaryDirty ? 'secondary' : 'outline'}>
            {primaryDirty ? 'Modified' : 'Clean'}
          </Badge>
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span>LSP Atomic WorkspaceEdit</span>
          <Badge variant="outline">Disk RPCs: {disk.appliedCalls}</Badge>
        </div>
      </div>

      <div className="h-[240px] w-full bg-editor-surface">
        <MonacoEditor
          fileId={primaryOpenFile.id}
          filePath={primaryOpenFile.filePath}
          viewStateKey={`fixture-rename:${primaryOpenFile.id}`}
          relativePath={primaryOpenFile.relativePath}
          content={INITIAL_PRIMARY_CODE}
          language="typescript"
          worktreeId={worktree.id}
          onContentChange={(val) => {
            useAppStore.getState().setEditorDraft(primaryOpenFile.id, val)
            useAppStore.getState().markFileDirty(primaryOpenFile.id, true)
          }}
          onSave={() => {}}
        />
      </div>

      <div className="grid grid-cols-2 gap-3 border-t border-border bg-background p-3 text-xs">
        <div className="space-y-1 rounded-md border border-border bg-card p-2.5">
          <div className="flex items-center justify-between">
            <span className="font-mono text-foreground">src/summary-panel.ts (Open Buffer)</span>
            <Badge variant={secondaryDirty ? 'secondary' : 'outline'}>
              {secondaryDirty ? 'Dirty Buffer' : 'Clean'}
            </Badge>
          </div>
          <div className="truncate font-mono text-2xs text-muted-foreground">{secondLine}</div>
        </div>
        <div className="space-y-1 rounded-md border border-border bg-card p-2.5">
          <div className="flex items-center justify-between">
            <span className="font-mono text-foreground">src/cli-report.ts (Host Disk)</span>
            <Badge variant={disk.appliedCalls > 0 ? 'secondary' : 'outline'}>
              {disk.appliedCalls > 0
                ? `Skipped ${disk.lastSkippedOpenBuffers.length} Open Buffers`
                : 'Unmodified'}
            </Badge>
          </div>
          <div className="truncate font-mono text-2xs text-muted-foreground">
            {disk.diskContent.split('\n')[1] ?? ''}
          </div>
        </div>
      </div>
    </div>
  )
}

async function openRenameBoxAndType(frame: HTMLElement, newIdentifier: string) {
  await waitUntil(() => frame.querySelector('.view-lines') !== null, 5000)
  const activeEditor = monaco.editor.getEditors().find((candidate) => {
    const node = candidate.getDomNode()
    return node !== null && frame.contains(node)
  })
  if (!activeEditor) {
    throw new Error('Mounted Monaco editor not found')
  }

  const contextAttached = await waitUntil(() => {
    const model = activeEditor.getModel()
    return model !== null && getMonacoLspCapabilityRegistry().resolveModelLspContext(model) !== null
  }, 5000)
  if (!contextAttached) {
    throw new Error('Editor model did not attach to LSP registry')
  }

  activeEditor.setPosition({ lineNumber: 3, column: 20 })
  activeEditor.focus()
  const renameRun = activeEditor.getAction('editor.action.rename')?.run()

  const opened = await waitUntil(() => {
    const box = document.querySelector<HTMLElement>('.rename-box')
    return Boolean(box?.querySelector('input') && box.getBoundingClientRect().height > 8)
  }, 4000)
  if (!opened) {
    throw new Error('Monaco F2 rename input box did not open')
  }

  const input = document.querySelector<HTMLInputElement>('.rename-box input')
  if (!input) {
    throw new Error('Rename input element missing')
  }
  input.focus()
  input.value = newIdentifier
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await wait(80)
  return { activeEditor, input, renameRun }
}

export const renameInputPrompt = defineFixture({
  width: 960,
  store: fixtureStore,
  setup: setupCrossFileRenameFixture,
  render: () => <CrossFileRenameFixtureView />,
  interact: async (frame) => {
    await openRenameBoxAndType(frame, 'computeFiscalTotal')
    await wait(120)
  }
})

export const crossFileRenameApplied = defineFixture({
  width: 960,
  store: fixtureStore,
  setup: setupCrossFileRenameFixture,
  render: () => <CrossFileRenameFixtureView />,
  interact: async (frame) => {
    const { activeEditor, input, renameRun } = await openRenameBoxAndType(
      frame,
      'computeFiscalTotal'
    )
    input.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true })
    )
    await wait(80)
    // Headless Chromium pages without OS focus may leave `editorFocus` false on first boot.
    if (document.querySelector('.rename-box')?.getBoundingClientRect().height) {
      const controller: unknown = activeEditor.getContribution('editor.contrib.renameController')
      if (
        typeof controller === 'object' &&
        controller !== null &&
        'acceptRenameInput' in controller &&
        typeof controller.acceptRenameInput === 'function'
      ) {
        controller.acceptRenameInput(false)
      }
    }
    await renameRun

    const updated = await waitUntil(
      () =>
        (frame.querySelector('.view-lines')?.textContent ?? '').includes('computeFiscalTotal') &&
        (retainedSecondModel?.getValue() ?? '').includes('computeFiscalTotal') &&
        diskSnapshot.diskContent.includes('computeFiscalTotal'),
      4000
    )
    if (!updated) {
      throw new Error('Cross-file rename did not update editor and sibling targets')
    }
    await wait(120)
  }
})
