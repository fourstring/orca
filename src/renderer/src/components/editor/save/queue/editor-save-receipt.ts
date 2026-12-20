import type { AppState } from '@/store/types'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { editorModelRegistry } from '@/lib/editor/monaco/editor-model-registry'
import type { FileWriteDiskConflict } from '../../../../../../shared/file-write/file-write-disk-precondition'
import { BYTE_ORDER_MARK } from '../../../../../../shared/text/byte-order-mark'
import {
  ORCA_EDITOR_FILE_SAVED_EVENT,
  type EditorFileSavedDetail
} from '../../autosave/editor-autosave'
import { getModelText } from '../../model-lifetime/buffer-text/monaco-model-file-text'
import type { EditorDiscardGeneration } from '../flush/editor-discard-epoch'
import { editorTabModelUri } from './editor-code-view-tab'
import type {
  EditorSaveOutcome,
  EditorSaveResult,
  EditorSaveTrigger
} from './editor-save-disk-precondition'

export type PreWriteLspSnapshot = {
  text: string
  version: number
}

export type EditorCommittedSaveReceipt = {
  fileId: string
  filePath: string
  recordId: string
  /** Exact disk content written (may include hidden UTF-8 BOM). */
  diskText: string
  /** Model-space text corresponding to `diskText` at write time. */
  modelText?: string
  /** Arbitrated LSP synced version captured right before disk write when attached. */
  syncedVersion?: number
  /** Internal queue generation tag so coalesced discarded callers never inherit a newer generation's write. */
  discardGeneration?: EditorDiscardGeneration
}

export type EditorSaveFileOutcome =
  | { committed: true; receipt?: EditorCommittedSaveReceipt }
  | { committed: false }

export type EditorSaveCallOptions = {
  capturePreWriteLspSnapshot?: () => PreWriteLspSnapshot | null
  onCommitted?: (receipt: EditorCommittedSaveReceipt) => void
}

export function buildBytesSaveOutcome(
  status: EditorSaveResult,
  file: OpenFile,
  recordId: string,
  discardGeneration: EditorDiscardGeneration
): EditorSaveOutcome {
  return status === 'written'
    ? {
        status: 'written',
        receipt: {
          fileId: file.id,
          filePath: file.filePath,
          recordId,
          diskText: '',
          discardGeneration
        }
      }
    : { status }
}

export function buildRefusedSaveOutcome(params: {
  state: AppState
  recordViewIds: readonly string[]
  sourceFile: OpenFile
  diskConflict: FileWriteDiskConflict
  trigger: EditorSaveTrigger
  sameResource: (state: AppState, source: OpenFile, view: OpenFile) => boolean
  markRefusal: (state: AppState, file: OpenFile, conflict: FileWriteDiskConflict) => void
}): EditorSaveOutcome {
  const { state, recordViewIds, sourceFile, diskConflict, trigger, sameResource, markRefusal } =
    params
  if (diskConflict === 'not-utf8' && trigger === 'user') {
    return { status: 'not-utf8' }
  }
  const entitled = state.openFiles.find(
    (file) => recordViewIds.includes(file.id) && sameResource(state, sourceFile, file)
  )
  if (entitled) {
    markRefusal(state, entitled, diskConflict)
  }
  return { status: diskConflict === 'not-utf8' ? 'failed' : 'blocked-stale' }
}

export function dispatchCommittedEditorFileSaved(
  fileId: string,
  contentToSave: string,
  settledViewIds: readonly string[],
  receipt: EditorCommittedSaveReceipt
): EditorSaveOutcome {
  if (settledViewIds.length > 0) {
    window.dispatchEvent(
      new CustomEvent<EditorFileSavedDetail>(ORCA_EDITOR_FILE_SAVED_EVENT, {
        detail: {
          fileId: settledViewIds.includes(fileId) ? fileId : settledViewIds[0],
          content: contentToSave,
          recordViewIds: settledViewIds
        }
      })
    )
  }
  return { status: 'written', receipt }
}

export function captureCommittedSaveReceipt(params: {
  state: AppState
  file: OpenFile
  recordId: string
  diskText: string
  discardGeneration: EditorDiscardGeneration
  capturePreWriteLspSnapshot?: () => PreWriteLspSnapshot | null
}): EditorCommittedSaveReceipt {
  const { state, file, recordId, diskText, discardGeneration, capturePreWriteLspSnapshot } = params
  const preWriteSnapshot = capturePreWriteLspSnapshot?.() ?? null
  let modelText = diskText
  if (preWriteSnapshot && preWriteSnapshot.text === diskText) {
    modelText = preWriteSnapshot.text
  } else {
    const registry = editorModelRegistry.get()
    const modelUri = registry ? editorTabModelUri(state, file, registry.Uri) : undefined
    const model =
      registry && modelUri ? registry.editor.getModel(registry.Uri.parse(modelUri)) : undefined
    if (model && !model.isDisposed() && getModelText(model) === diskText) {
      modelText = model.getValue()
    } else if (
      preWriteSnapshot &&
      !preWriteSnapshot.text.startsWith(BYTE_ORDER_MARK) &&
      diskText === BYTE_ORDER_MARK + preWriteSnapshot.text
    ) {
      modelText = preWriteSnapshot.text
    }
  }
  const syncedVersion =
    preWriteSnapshot !== null
      ? preWriteSnapshot.text === modelText
        ? preWriteSnapshot.version
        : Math.max(0, preWriteSnapshot.version - 1)
      : undefined
  return {
    fileId: file.id,
    filePath: file.filePath,
    recordId,
    diskText,
    modelText,
    ...(syncedVersion !== undefined ? { syncedVersion } : {}),
    discardGeneration
  }
}
