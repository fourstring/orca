import type {
  AppStoreApi,
  EditorQueueSaveOptions,
  EditorSaveQueue
} from './editor-save-queue-contract'
import {
  clearScheduledEditorAutoSave,
  createEditorAutoSaveScan
} from '../../autosave/editor-autosave-scan'

import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { isAutosaveSuspendedForFile } from '../../autosave/editor-autosave'
import {
  flushEditorViewsForSave,
  hasPendingEditorBufferChange
} from '../flush/editor-pending-flush'
import { createAutoSaveHolds, editorPathHoldKey } from '../../autosave/editor-autosave-holds'
import {
  editorBufferIdOfView,
  editorBufferSiblingViewIds
} from '@/store/slices/editor/buffers/editor-buffer-views'
import { getDiskBaselineSignature } from '../../../../../../shared/file-write/disk-baseline-signature'
import { setModelExternalMutation, waitForModelBaselineRestamps } from './editor-save-rebaseline'
import {
  editorSavePrecondition,
  type EditorSaveOutcome,
  type EditorSaveResult,
  type EditorSaveTrigger
} from './editor-save-disk-precondition'
import { buildBytesSaveOutcome } from './editor-save-receipt'
import { executeEditorDiskWrite } from './editor-save-disk-write'
import { editorSaveTransform } from '../transforms/editor-save-transform-pipeline'
import { withEditorFileWriteLock } from './editor-file-write-lock'
import { liveEditorSaveWriter, captureEditorSaveRequest } from './editor-save-writer-view'
import { createEditorSaveSlots, type EditorSaveRequest } from './editor-save-slots'
import { EditorSaveDiscardedError } from '../flush/editor-discard-epoch'
import { hasEditorBytesDraft, saveEditorBytesDraft } from '../bytes/editor-bytes-documents'
import { insertFinalNewlineBeforeSave } from '../transforms/editor-final-newline'

// Keep debounce and settle coordination with the queue to prevent competing saves.
export function createEditorSaveQueue(store: AppStoreApi): EditorSaveQueue {
  const autoSaveTimers = new Map<string, number>()
  const autoSaveScheduledContent = new Map<string, string>()

  const recordKeyOf = (fileId: string): string => editorBufferIdOfView(store.getState(), fileId)

  const clearScheduledAutoSave = (key: string): void =>
    clearScheduledEditorAutoSave(autoSaveTimers, autoSaveScheduledContent, key)

  const holds = createAutoSaveHolds(store.getState, () => syncAutoSave())

  const writeSave = async (
    writerId: string,
    writerViewIds: readonly string[],
    request: EditorSaveRequest
  ): Promise<EditorSaveOutcome> => {
    const { trigger, requestedFromCodeView } = request
    if (!('operation' in request.invocation)) {
      throw request.invocation.error
    }
    const { operation, access } = request.invocation
    const state = store.getState()
    // A writer closed during the lock wait can leave siblings holding the record’s text.
    const liveFile = liveEditorSaveWriter(state, writerId, writerViewIds, trigger, operation.file)
    if (!liveFile) {
      return { status: 'failed' }
    }
    const fileId = liveFile.id
    // Track views across mid-write closure and record rekeys, which retain views but change IDs.
    const recordViewIds = [fileId, ...editorBufferSiblingViewIds(state, fileId)]
    // Read-only artifact tabs must never write agent-owned files.
    if (liveFile.readOnly === true) {
      return { status: 'failed' }
    }

    if (liveFile.pendingOwnerMigration === true) {
      if (trigger === 'autosave') {
        return { status: 'failed' }
      }
      throw new Error('This file is still restoring its workspace owner. Try saving again.')
    }

    // Explicit saves bypass autosave suspension but remain guarded; only Overwrite grants conflict consent.
    if (
      trigger === 'autosave' &&
      (isAutosaveSuspendedForFile(liveFile) || holds.isHeld(state, liveFile))
    ) {
      return { status: 'failed' }
    }

    const nothingToWrite: Exclude<EditorSaveResult, 'written'> =
      trigger === 'autosave' ? 'failed' : 'skipped'
    // Check the queued record’s generation before flushing discarded text; rejoined views may now have a different generation.
    const discarded = (): boolean => request.discardGeneration.discarded
    if (discarded()) {
      return { status: nothingToWrite }
    }
    if (!(await flushEditorViewsForSave(store.getState, fileId, trigger === 'autosave'))) {
      return { status: discarded() ? nothingToWrite : 'failed' }
    }
    // Earlier saves or reloads can leave a queued dirty request with nothing to write.
    const isDirty = store.getState().openFiles.find((file) => file.id === fileId)?.isDirty === true
    if (!isDirty && request.requestedDirty && trigger !== 'overwrite') {
      return { status: nothingToWrite }
    }
    const buffered = store.getState().editorDrafts[fileId] ?? request.fallbackContent
    let transformedContent = buffered
    try {
      const transformed = editorSaveTransform(store, liveFile, request, buffered)
      transformedContent = transformed ? await transformed : buffered
    } catch (error) {
      if (error instanceof EditorSaveDiscardedError) {
        return { status: nothingToWrite }
      }
      throw error
    }
    if (
      trigger === 'autosave' &&
      hasPendingEditorBufferChange(store.getState(), fileId) &&
      liveFile.lastKnownDiskSignature === getDiskBaselineSignature(transformedContent)
    ) {
      return { status: 'failed' }
    }
    operation.assertAuthorityCurrent()
    const fileContext = operation.mutationContext()
    const assertWriterCurrent = (): OpenFile => {
      operation.assertAuthorityCurrent()
      const current = liveEditorSaveWriter(
        store.getState(),
        fileId,
        recordViewIds,
        trigger,
        operation.file
      )
      if (
        !current ||
        current.pendingOwnerMigration ||
        (trigger === 'autosave' && isAutosaveSuspendedForFile(current))
      ) {
        throw new Error('This file is no longer open for saving.')
      }
      return current
    }
    if (hasEditorBytesDraft(fileId)) {
      const bytesStatus = await saveEditorBytesDraft(
        store.getState,
        liveFile,
        fileContext,
        trigger,
        discarded,
        assertWriterCurrent
      )
      return buildBytesSaveOutcome(
        bytesStatus,
        liveFile,
        request.recordId,
        request.discardGeneration
      )
    }
    const precondition = editorSavePrecondition(liveFile, trigger)
    if (precondition.kind === 'blocked') {
      setModelExternalMutation(store.getState(), fileId, 'changed')
      return { status: 'blocked-stale' }
    }
    let contentToSave = transformedContent
    if (store.getState().settings?.editorInsertFinalNewline === true && requestedFromCodeView) {
      if (discarded()) {
        return { status: nothingToWrite }
      }
      contentToSave = insertFinalNewlineBeforeSave(
        store.getState(),
        assertWriterCurrent(),
        transformedContent,
        buffered
      )
    }
    return executeEditorDiskWrite({
      store,
      fileId,
      liveFile,
      sourceFile: operation.file,
      recordViewIds,
      fileContext,
      access,
      precondition,
      contentToSave,
      request,
      nothingToWrite,
      discarded,
      assertWriterCurrent
    })
  }

  const slots = createEditorSaveSlots(async (request) => {
    if (!('operation' in request.invocation)) {
      if (request.trigger === 'autosave') {
        return { status: 'failed' }
      }
      throw request.invocation.error
    }
    const { operation } = request.invocation
    // A queued save outlives its asking view while sibling views retain the record.
    const askedView = (): OpenFile | null =>
      liveEditorSaveWriter(
        store.getState(),
        request.fileId,
        request.viewIds,
        request.trigger,
        operation.file
      )
    const asked = askedView()
    if (asked) {
      await waitForModelBaselineRestamps(store.getState(), asked)
    }
    const view = askedView()
    if (!view) {
      return { status: 'failed' }
    }
    const viewIds = editorBufferSiblingViewIds(store.getState(), view.id)
    // Serialize edit, unstaged-diff and combined-diff writes to the same physical file.
    return withEditorFileWriteLock(editorPathHoldKey(store.getState(), view, view.filePath), () =>
      writeSave(view.id, viewIds, request)
    )
  })

  const captureRequest = (
    file: OpenFile,
    fallbackContent: string,
    trigger: EditorSaveTrigger,
    options?: EditorQueueSaveOptions
  ): EditorSaveRequest => captureEditorSaveRequest(store, file, fallbackContent, trigger, options)
  const enqueueSave = (request: EditorSaveRequest): Promise<EditorSaveResult> => {
    clearScheduledAutoSave(request.recordId)
    return slots.enqueue(request.recordId, request)
  }
  const enqueueSaveWithOutcome = (request: EditorSaveRequest): Promise<EditorSaveOutcome> => {
    clearScheduledAutoSave(request.recordId)
    return slots.enqueueOutcome(request.recordId, request)
  }
  const queueSave: EditorSaveQueue['queueSave'] = (file, content, trigger = 'user', options) =>
    enqueueSave(captureRequest(file, content, trigger, options))
  const queueSaveWithOutcome: EditorSaveQueue['queueSaveWithOutcome'] = (
    file,
    content,
    trigger = 'user',
    options
  ) => enqueueSaveWithOutcome(captureRequest(file, content, trigger, options))

  const settleFileSaves = async (fileId: string, flush = true): Promise<void> => {
    // Flush debounced rich-text serialization before dropping its timer.
    if (flush) {
      await flushEditorViewsForSave(store.getState, fileId)
    }
    const key = recordKeyOf(fileId)
    clearScheduledAutoSave(key)
    await slots.settle(key)
  }

  const syncAutoSave = createEditorAutoSaveScan(
    store,
    holds,
    autoSaveTimers,
    autoSaveScheduledContent,
    clearScheduledAutoSave,
    captureRequest,
    enqueueSave
  )

  const dispose = (): void => {
    for (const timerId of autoSaveTimers.values()) {
      window.clearTimeout(timerId)
    }
    autoSaveTimers.clear()
    autoSaveScheduledContent.clear()
    slots.clear()
    holds.dispose()
  }

  return {
    queueSave,
    queueSaveWithOutcome,
    settleFileSaves,
    holdAutoSave: holds.hold,
    syncAutoSave,
    dispose
  }
}
