import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type { LocalFileAccess } from '../../../../../../shared/file-access/local-file-access'
import type { FileWriteResult } from '../../../../../../shared/file-write/file-write-disk-precondition'
import type { RuntimeFileOperationArgs } from '@/runtime/files/runtime-file-client-types'
import {
  clearSelfWrite,
  recordSelfWrite,
  SELF_WRITE_REMOTE_TTL_MS
} from '../../external-changes/editor-self-write-registry'
import { EditorSaveDiscardedError } from '../flush/editor-discard-epoch'
import {
  editorSaveGrant,
  writeEditorSave,
  type EditorSaveOutcome,
  type EditorSaveResult,
  type EditorSaveWrite
} from './editor-save-disk-precondition'
import type { AppStoreApi } from './editor-save-queue-contract'
import { markEditorSaveRefusal, settleEditorRecordAfterWrite } from './editor-save-rebaseline'
import {
  buildRefusedSaveOutcome,
  captureCommittedSaveReceipt,
  dispatchCommittedEditorFileSaved
} from './editor-save-receipt'
import type { EditorSaveRequest } from './editor-save-slots'
import { sameEditorSaveResource } from './editor-save-writer-view'

export async function executeEditorDiskWrite(params: {
  store: AppStoreApi
  fileId: string
  liveFile: OpenFile
  sourceFile: OpenFile
  recordViewIds: readonly string[]
  fileContext: RuntimeFileOperationArgs
  access: LocalFileAccess | undefined
  precondition: EditorSaveWrite
  contentToSave: string
  request: EditorSaveRequest
  nothingToWrite: Exclude<EditorSaveResult, 'written'>
  discarded: () => boolean
  assertWriterCurrent: () => OpenFile
}): Promise<EditorSaveOutcome> {
  const {
    store,
    fileId,
    liveFile,
    sourceFile,
    recordViewIds,
    fileContext,
    access,
    precondition,
    contentToSave,
    request,
    nothingToWrite,
    discarded,
    assertWriterCurrent
  } = params
  const receipt = captureCommittedSaveReceipt({
    state: store.getState(),
    file: liveFile,
    recordId: request.recordId,
    diskText: contentToSave,
    discardGeneration: request.discardGeneration,
    capturePreWriteLspSnapshot: request.capturePreWriteLspSnapshot
  })
  recordSelfWrite(
    liveFile.filePath,
    contentToSave,
    liveFile.runtimeEnvironmentId,
    fileContext.connectionId || liveFile.runtimeEnvironmentId?.trim()
      ? SELF_WRITE_REMOTE_TTL_MS
      : undefined
  )
  let writeResult: FileWriteResult
  try {
    writeResult = await writeEditorSave(
      fileContext,
      liveFile.filePath,
      contentToSave,
      access,
      precondition,
      () => {
        assertWriterCurrent()
        if (discarded()) {
          throw new EditorSaveDiscardedError()
        }
      },
      editorSaveGrant(liveFile, fileContext, () => store.getState())
    )
  } catch (error) {
    clearSelfWrite(liveFile.filePath, liveFile.runtimeEnvironmentId)
    if (error instanceof EditorSaveDiscardedError) {
      return { status: nothingToWrite }
    }
    throw error
  }
  if (!writeResult.ok) {
    clearSelfWrite(liveFile.filePath, liveFile.runtimeEnvironmentId)
    return buildRefusedSaveOutcome({
      state: store.getState(),
      recordViewIds,
      sourceFile,
      diskConflict: writeResult.diskConflict,
      trigger: request.trigger,
      sameResource: sameEditorSaveResource,
      markRefusal: markEditorSaveRefusal
    })
  }
  if (writeResult.unchanged) {
    clearSelfWrite(liveFile.filePath, liveFile.runtimeEnvironmentId)
  }
  const settledViewIds = settleEditorRecordAfterWrite(
    store,
    recordViewIds,
    sourceFile,
    contentToSave,
    discarded()
  )
  return dispatchCommittedEditorFileSaved(fileId, contentToSave, settledViewIds, receipt)
}
