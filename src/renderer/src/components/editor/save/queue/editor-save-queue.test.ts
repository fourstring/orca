import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { createEditorSaveQueue } from './editor-save-queue'
import type { EditorSaveQueue } from './editor-save-queue-contract'
import { createEditorSaveSlots, type EditorSaveRequest } from './editor-save-slots'
import { __clearSelfWriteRegistryForTests } from '../../external-changes/editor-self-write-registry'
import {
  createEditorStore,
  createFakeEditorDisk,
  stubEditorWindowWithDisk,
  withLoadedBaselines,
  type FakeEditorDisk
} from '../../autosave/editor-autosave-controller-test-fixture'

vi.mock('@/lib/workspace/ownership/connection-context', () => ({
  getConnectionIdForFile: () => undefined
}))

const PATH = '/repo/a.ts'

function tab(id: string, patch: Partial<OpenFile> = {}): OpenFile {
  return {
    id,
    filePath: PATH,
    relativePath: 'a.ts',
    worktreeId: 'wt-1',
    language: 'typescript',
    isDirty: false,
    mode: 'edit',
    ...patch
  }
}

function holdNextWrite(disk: FakeEditorDisk): () => void {
  let release = (): void => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  // The first held write has no prior write to conflict with.
  disk.fs.writeFile.mockImplementationOnce(
    async ({ filePath, content }: { filePath: string; content: string }) => {
      await gate
      disk.files.set(filePath, content)
      return { ok: true }
    }
  )
  return release
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('editor save queue: one running and one queued save per record', () => {
  let disk: FakeEditorDisk
  let store: ReturnType<typeof createEditorStore>
  let queue: EditorSaveQueue

  const edit = (id: string, text: string): void => {
    store.getState().setEditorDraft(id, text)
    store.getState().markFileDirty(id, true)
  }
  const file = (id: string): OpenFile => {
    const found = store.getState().openFiles.find((openFile) => openFile.id === id)
    if (!found) {
      throw new Error(`no tab ${id}`)
    }
    return found
  }
  const writtenContents = (): string[] => disk.fs.writeFile.mock.calls.map(([args]) => args.content)

  beforeEach(() => {
    disk = stubEditorWindowWithDisk(createFakeEditorDisk({ [PATH]: '' }))
    store = createEditorStore()
    store.setState({ openFiles: [tab('a')] })
    withLoadedBaselines(store, disk)
    queue = createEditorSaveQueue(store)
  })

  afterEach(() => {
    queue.dispose()
    __clearSelfWriteRegistryForTests()
    vi.unstubAllGlobals()
  })

  it('coalesces requests behind a running save into one save of the latest text', async () => {
    edit('a', 'a')
    const release = holdNextWrite(disk)
    const first = queue.queueSave(file('a'), 'a')
    await flush()
    edit('a', 'ab')
    const second = queue.queueSave(file('a'), 'ab', 'autosave')
    edit('a', 'abc')
    const third = queue.queueSave(file('a'), 'abc')
    expect(third).toBe(second)

    release()
    expect(await Promise.all([first, second, third])).toEqual(['written', 'written', 'written'])
    expect(writtenContents()).toEqual(['a', 'abc'])
    expect(disk.files.get(PATH)).toBe('abc')
    expect(file('a').isDirty).toBe(false)
  })

  it('serializes two tabs writing one file (edit + unstaged diff)', async () => {
    store.setState({
      openFiles: [
        ...store.getState().openFiles,
        tab('diff', { mode: 'diff', diffSource: 'unstaged' })
      ]
    })
    withLoadedBaselines(store, disk)
    edit('a', 'from edit')
    edit('diff', 'from diff')
    const release = holdNextWrite(disk)
    const editSave = queue.queueSave(file('a'), 'from edit')
    await flush()
    const diffSave = queue.queueSave(file('diff'), 'from diff')
    await flush()
    expect(disk.fs.writeFile).toHaveBeenCalledTimes(1)

    release()
    expect(await editSave).toBe('written')
    expect(await diffSave).toBe('blocked-stale')
    expect(disk.files.get(PATH)).toBe('from edit')
  })

  it('settle (rename, delete, hot exit) drains the running and queued saves, cancelling neither', async () => {
    edit('a', 'a')
    const release = holdNextWrite(disk)
    const first = queue.queueSave(file('a'), 'a')
    await flush()
    edit('a', 'ab')
    const queued = queue.queueSave(file('a'), 'ab')
    let settled = false
    const settle = queue.settleFileSaves('a').then(() => {
      settled = true
    })
    await flush()
    expect(settled).toBe(false)

    release()
    await settle
    expect(await first).toBe('written')
    expect(await queued).toBe('written')
    expect(disk.files.get(PATH)).toBe('ab')
    expect(file('a').isDirty).toBe(false)
  })

  it('does not emit unhandledRejection when enqueueOutcome rejects while status callers still observe rejection (R32)', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', onUnhandled)
    const makeSlotRequest = (
      recordId: string,
      discardGeneration = { discarded: false }
    ): EditorSaveRequest => ({
      invocation: { error: new Error('unused') },
      viewIds: [recordId],
      fileId: recordId,
      fallbackContent: 'draft',
      trigger: 'user',
      requestedDirty: true,
      requestedFromCodeView: true,
      recordId,
      discardGeneration
    })
    try {
      // 1. Direct explicit save via queueSaveWithOutcome failing on disk write: zero unhandledRejection.
      edit('a', 'failing content')
      const diskError = new Error('EACCES: permission denied')
      disk.fs.writeFile.mockRejectedValueOnce(diskError)
      await expect(queue.queueSaveWithOutcome(file('a'), 'failing content')).rejects.toBe(diskError)
      await flush()
      expect(unhandled).toEqual([])

      // 2. Queued enqueueOutcome + discardGeneration change rejecting: zero unhandledRejection.
      const queuedError = new Error('queued write failed')
      let releaseFirst = (): void => {}
      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve
      })
      let queuedCalls = 0
      const queuedSlots = createEditorSaveSlots(async () => {
        queuedCalls += 1
        if (queuedCalls === 1) {
          await firstGate
          return { status: 'written' }
        }
        throw queuedError
      })
      const running = queuedSlots.enqueueOutcome('rec-q', makeSlotRequest('rec-q'))
      const q1 = queuedSlots.enqueueOutcome('rec-q', makeSlotRequest('rec-q', { discarded: false }))
      const q2 = queuedSlots.enqueueOutcome('rec-q', makeSlotRequest('rec-q', { discarded: false }))
      releaseFirst()
      expect(await running).toEqual({ status: 'written' })
      await expect(q1).rejects.toBe(queuedError)
      await expect(q2).rejects.toBe(queuedError)
      await flush()
      expect(unhandled).toEqual([])

      // 3. Callers requesting status via enqueue (running + coalesced queued) still observe rejection.
      const statusError = new Error('status write failed')
      let releaseStatusFirst = (): void => {}
      const statusGate = new Promise<void>((resolve) => {
        releaseStatusFirst = resolve
      })
      let statusCalls = 0
      const statusSlots = createEditorSaveSlots(async () => {
        statusCalls += 1
        if (statusCalls === 1) {
          await statusGate
          return { status: 'written' }
        }
        throw statusError
      })
      const sharedGen = { discarded: false }
      const s1 = statusSlots.enqueue('rec-s', makeSlotRequest('rec-s', sharedGen))
      const s2 = statusSlots.enqueue('rec-s', makeSlotRequest('rec-s', sharedGen))
      const s3 = statusSlots.enqueue('rec-s', makeSlotRequest('rec-s', sharedGen))
      expect(s3).toBe(s2)
      releaseStatusFirst()
      expect(await s1).toBe('written')
      await expect(s2).rejects.toBe(statusError)
      await expect(s3).rejects.toBe(statusError)
      await flush()
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
