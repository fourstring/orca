// Don’t Save must void queued saves, including requests waiting on the remote host before writing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { requestEditorFileSave } from '../../autosave/editor-autosave'
import { attachEditorAutosaveController } from '../../autosave/editor-autosave-controller'
import {
  discardEditorBuffer,
  discardEditorFileChangesAndClose
} from './discard-editor-file-changes'
import { registerPendingEditorFlush } from './editor-pending-flush'
import { attemptEditorFileSave } from '../commands/editor-file-save-attempt'
import { runLspAwareEditorSave } from '../../monaco/lsp-aware-editor-save'
import { LspDocumentSyncArbiter } from '@/lib/editor/lsp/document-sync/lsp-document-sync-arbiter'
import { MonacoLspCapabilityRegistry } from '@/lib/editor/lsp/monaco-bridge/monaco-lsp-capability-registry'
import {
  createFakeLspClient,
  createFakeMonacoHarness,
  createFakeMonacoModel
} from '@/lib/editor/lsp/monaco-bridge/monaco-lsp-bridge-test-harness'
import { LOCAL_LSP_HOST_ROUTE } from '@/runtime/lsp/lsp-runtime-client'

import { __clearSelfWriteRegistryForTests } from '../../external-changes/editor-self-write-registry'
import type * as MutationClient from '@/runtime/files/mutations/runtime-file-mutation-client'
import {
  createEditorStore,
  createFakeEditorDisk,
  stubEditorWindowWithDisk,
  withLoadedBaselines,
  type FakeEditorDisk
} from '../../autosave/editor-autosave-controller-test-fixture'

const storeRef = vi.hoisted((): { current: ReturnType<typeof createEditorStore> | null } => ({
  current: null
}))
vi.mock('@/store/index', () => ({ useAppStore: { getState: () => storeRef.current?.getState() } }))
vi.mock('@/lib/workspace/ownership/connection-context', () => ({
  getConnectionIdForFile: () => undefined
}))
// Hold the remote capability/status round trip before bytes are sent.
const hostCheck = vi.hoisted((): { wait: Promise<void> | null; arrived?: () => void } => ({
  wait: null
}))
vi.mock('@/runtime/files/mutations/runtime-file-mutation-client', async (importOriginal) => {
  const actual = await importOriginal<typeof MutationClient>()
  return {
    ...actual,
    writeRuntimeFile: async (...args: Parameters<typeof actual.writeRuntimeFile>) => {
      hostCheck.arrived?.()
      await hostCheck.wait
      return actual.writeRuntimeFile(...args)
    }
  }
})

const PATH = '/repo/a.ts'

function gate(): { wait: Promise<void>; open: () => void } {
  let open = (): void => {}
  const wait = new Promise<void>((resolve) => {
    open = resolve
  })
  return { wait, open }
}

function holdNextWrite(disk: FakeEditorDisk): () => void {
  const { wait, open } = gate()
  // Why: the held write is always the first, so it lands unconditionally.
  disk.fs.writeFile.mockImplementationOnce(
    async ({ filePath, content }: { filePath: string; content: string }) => {
      await wait
      disk.files.set(filePath, content)
      return { ok: true }
    }
  )
  return open
}

describe("Don't Save against running and queued saves", () => {
  let disk: FakeEditorDisk
  let store: ReturnType<typeof createEditorStore>
  let detach: () => void

  const edit = (text: string): void => {
    store.getState().setEditorDraft(PATH, text)
    store.getState().markFileDirty(PATH, true)
  }
  const written = (): string[] => disk.fs.writeFile.mock.calls.map(([args]) => args.content)

  function setUp(files: Record<string, string>): void {
    disk = stubEditorWindowWithDisk(createFakeEditorDisk(files))
    store = createEditorStore()
    storeRef.current = store
    store.setState({
      browserTabsByWorktree: {},
      tabsByWorktree: {},
      activeBrowserTabIdByWorktree: {},
      unifiedTabsByWorktree: {}
    })
    store.getState().openFile({
      filePath: PATH,
      relativePath: 'a.ts',
      worktreeId: 'wt-1',
      language: 'typescript',
      mode: 'edit'
    })
    withLoadedBaselines(store, createFakeEditorDisk({ [PATH]: '' }))
    detach = attachEditorAutosaveController(store)
  }

  beforeEach(() => {
    vi.useFakeTimers()
    setUp({ [PATH]: '' })
  })

  afterEach(() => {
    hostCheck.wait = null
    hostCheck.arrived = undefined
    detach()
    vi.useRealTimers()
    __clearSelfWriteRegistryForTests()
    vi.unstubAllGlobals()
  })

  it('keeps the running save and never writes a queued autosave', async () => {
    edit('a')
    const release = holdNextWrite(disk)
    const running = requestEditorFileSave({ fileId: PATH })
    await vi.advanceTimersByTimeAsync(0)
    edit('ab')
    // The autosave timer fires and queues behind the running save.
    await vi.advanceTimersByTimeAsync(1000)

    const discard = discardEditorFileChangesAndClose(PATH)
    release()
    await Promise.all([running, discard])
    await vi.advanceTimersByTimeAsync(5000)

    expect(written()).toEqual(['a'])
    expect(disk.files.get(PATH)).toBe('a')
  })

  it("a notebook republishing its retained cells after Don't Save writes nothing", async () => {
    edit('a')
    const release = holdNextWrite(disk)
    const running = requestEditorFileSave({ fileId: PATH })
    await vi.advanceTimersByTimeAsync(0)
    edit('ab')
    const queued = requestEditorFileSave({ fileId: PATH })
    // Match retained notebook drafts that republish discarded cells on flush.
    const unregister = registerPendingEditorFlush(PATH, () => edit('cells'))
    try {
      const discard = discardEditorFileChangesAndClose(PATH)
      release()
      await Promise.all([running, queued, discard])
      await vi.advanceTimersByTimeAsync(5000)
    } finally {
      unregister()
    }

    expect(written()).toEqual(['a'])
    expect(disk.files.get(PATH)).toBe('a')
  })

  it('never sends a stale Overwrite after discard and reopening the same file', async () => {
    const waiting = gate()
    const arrived = gate()
    hostCheck.wait = waiting.wait
    hostCheck.arrived = arrived.open
    edit('discarded draft')
    const saving = requestEditorFileSave({ fileId: PATH, overwrite: true })
    await vi.advanceTimersByTimeAsync(0)
    await arrived.wait
    const discarding = discardEditorBuffer(PATH)
    store.getState().closeFile(PATH)
    store.getState().openFile({
      filePath: PATH,
      relativePath: 'a.ts',
      worktreeId: 'wt-1',
      language: 'typescript',
      mode: 'edit'
    })
    withLoadedBaselines(store, createFakeEditorDisk({ [PATH]: '' }))
    edit('new draft')
    hostCheck.wait = null
    waiting.open()
    const [, release] = await Promise.all([saving, discarding])
    release()
    expect(disk.files.get(PATH)).toBe('')
    await requestEditorFileSave({ fileId: PATH })
    expect(disk.files.get(PATH)).toBe('new draft')
  })

  it('a save asked for after the discard still writes', async () => {
    edit('a')
    const release = await discardEditorBuffer(PATH)
    release()
    edit('fresh')
    await requestEditorFileSave({ fileId: PATH })

    expect(disk.files.get(PATH)).toBe('fresh')
  })

  it('a view republishing the dropped text during the drain gets no autosave', async () => {
    edit('a')
    const release = holdNextWrite(disk)
    const running = requestEditorFileSave({ fileId: PATH })
    await vi.advanceTimersByTimeAsync(0)

    const discard = discardEditorFileChangesAndClose(PATH)
    // A mounted rich or notebook view restores its cells while the running save drains.
    edit('cells')
    await vi.advanceTimersByTimeAsync(2000)
    release()
    await Promise.all([running, discard])
    await vi.advanceTimersByTimeAsync(5000)

    expect(written()).toEqual(['a'])
  })

  it("queued explicit save cancelled by Don't Save returns non-committed and never fires LSP didSave (#17)", async () => {
    const harness = createFakeMonacoHarness()
    const fakeLsp = createFakeLspClient()
    const registry = new MonacoLspCapabilityRegistry({
      monaco: harness.monaco,
      client: fakeLsp.client
    })
    const arbiter = new LspDocumentSyncArbiter(registry)
    const model = createFakeMonacoModel(`file://${PATH}`, 'typescript', 'a', 1)
    harness.models.set(model.uri.toString(), model)
    const attach = arbiter.attachModeAModel({
      model,
      context: {
        route: LOCAL_LSP_HOST_ROUTE,
        worktree: 'id:wt-1',
        filePath: PATH,
        languageId: 'typescript',
        documentUri: `file://${PATH}`
      }
    })

    // Hold save #1 on slow I/O, then edit and queue explicit save #2 via runLspAwareEditorSave + attemptEditorFileSave.
    edit('a')
    const release = holdNextWrite(disk)
    const running = requestEditorFileSave({ fileId: PATH })
    await vi.advanceTimersByTimeAsync(0)

    edit('ab')
    model.emitEdit(
      'ab',
      { startLineNumber: 1, startColumn: 2, endLineNumber: 1, endColumn: 2 },
      'b',
      0
    )
    const callsBeforeQueuedSave = fakeLsp.syncedCalls.length
    const queuedSave = runLspAwareEditorSave({
      diskContent: 'ab',
      getModel: () => model,
      captureSaveSnapshot: attach.captureSaveSnapshot,
      onSave: (diskContent, options) =>
        attemptEditorFileSave({
          fileId: PATH,
          fallbackContent: diskContent,
          capturePreWriteLspSnapshot: options?.capturePreWriteLspSnapshot,
          onCommitted: options?.onCommitted
        })
    })

    // Choose Don't Save while save #2 is waiting in the queue (keeping attachment alive to prove queue outcome gates didSave).
    const discarding = discardEditorBuffer(PATH)
    release()
    const [runningOutcome, queuedCommitted, releaseHold] = await Promise.all([
      running,
      queuedSave,
      discarding
    ])
    releaseHold()

    expect(runningOutcome.committed).toBe(true)
    expect(queuedCommitted).toBe(false)
    expect(written()).toEqual(['a'])
    expect(disk.files.get(PATH)).toBe('a')
    expect(
      fakeLsp.syncedCalls.slice(callsBeforeQueuedSave).some((call) => call.syncKind === 'save')
    ).toBe(false)

    attach.dispose()
    registry.dispose()
  })
})
