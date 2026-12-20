import type { StoreApi } from 'zustand'
import type { AppState } from '@/store/types'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import type {
  EditorSaveOutcome,
  EditorSaveResult,
  EditorSaveTrigger,
  PreWriteLspSnapshot
} from './editor-save-disk-precondition'

export type AppStoreApi = Pick<StoreApi<AppState>, 'getState' | 'setState' | 'subscribe'>

export type EditorQueueSaveOptions = {
  capturePreWriteLspSnapshot?: () => PreWriteLspSnapshot | null
}

export type EditorSaveQueue = {
  queueSave: (
    file: OpenFile,
    fallbackContent: string,
    trigger?: EditorSaveTrigger,
    options?: EditorQueueSaveOptions
  ) => Promise<EditorSaveResult>
  queueSaveWithOutcome: (
    file: OpenFile,
    fallbackContent: string,
    trigger?: EditorSaveTrigger,
    options?: EditorQueueSaveOptions
  ) => Promise<EditorSaveOutcome>
  /** Flushes pending text, drops the autosave timer, then waits for the running and queued saves. */
  settleFileSaves: (fileId: string, flush?: boolean) => Promise<void>
  /** Pauses autosave of these files (hold keys), in every workspace, until the release runs. */
  holdAutoSave: (keys: ReadonlySet<string>) => () => void
  syncAutoSave: () => void
  dispose: () => void
}
