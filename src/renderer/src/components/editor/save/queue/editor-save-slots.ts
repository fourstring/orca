import type { EditorDiscardGeneration } from '../flush/editor-discard-epoch'
import type { acquireEditorFileOperation } from '@/lib/editor/file-operations/editor-file-operation-owner'
import type { LocalFileAccess } from '../../../../../../shared/file-access/local-file-access'
import type {
  EditorSaveOutcome,
  EditorSaveResult,
  EditorSaveTrigger,
  PreWriteLspSnapshot
} from './editor-save-disk-precondition'

export type EditorSaveAcquisition =
  | {
      operation: ReturnType<typeof acquireEditorFileOperation>
      access: LocalFileAccess | undefined
    }
  | { error: unknown }

export type EditorSaveRequest = {
  invocation: EditorSaveAcquisition
  viewIds: readonly string[]
  fileId: string
  fallbackContent: string
  trigger: EditorSaveTrigger
  /** Dirty when asked: finding the tab clean later means its edits were saved or dropped. */
  requestedDirty: boolean
  /** Preserve the saving view's kind if a different view takes over. */
  requestedFromCodeView: boolean
  /** The record the request was queued under; `discardGeneration` fences its pending work. */
  recordId: string
  /** A discard since the request voids it, whatever the trigger. */
  discardGeneration: EditorDiscardGeneration
  /** Optional pre-write LSP snapshot callback bound to the requesting view's attachment. */
  capturePreWriteLspSnapshot?: () => PreWriteLspSnapshot | null
}

type QueuedSaveSlot = {
  request: EditorSaveRequest
  rawPromise: Promise<EditorSaveOutcome>
  promise: Promise<EditorSaveOutcome>
  statusPromise?: Promise<EditorSaveResult>
}

type SaveSlot = {
  running: Promise<void>
  queued?: QueuedSaveSlot
}

const TRIGGER_RANK: Record<EditorSaveTrigger, number> = {
  autosave: 0,
  user: 1,
  restart: 1,
  convert: 2,
  overwrite: 3
}

const ignore = (): void => undefined

/** Per record: one running save, plus at most one queued save that later requests join. */
export function createEditorSaveSlots(
  run: (request: EditorSaveRequest) => Promise<EditorSaveOutcome>
): {
  enqueueOutcome: (key: string, request: EditorSaveRequest) => Promise<EditorSaveOutcome>
  enqueue: (key: string, request: EditorSaveRequest) => Promise<EditorSaveResult>
  /** Waits for the running and queued saves; cancels neither. */
  settle: (key: string) => Promise<void>
  clear: () => void
} {
  const slots = new Map<string, SaveSlot>()

  const guardGenerationOutcome = (
    promise: Promise<EditorSaveOutcome>,
    generation: EditorDiscardGeneration,
    trigger: EditorSaveTrigger
  ): Promise<EditorSaveOutcome> =>
    promise.then((outcome) => {
      if (
        outcome.status === 'written' &&
        outcome.receipt?.discardGeneration !== undefined &&
        outcome.receipt.discardGeneration !== generation
      ) {
        return { status: trigger === 'autosave' ? 'failed' : 'skipped' }
      }
      return outcome
    })

  const enqueueEntry = (
    key: string,
    incoming: EditorSaveRequest
  ): { promise: Promise<EditorSaveOutcome>; queued?: QueuedSaveSlot } => {
    const slot = slots.get(key)
    if (slot?.queued) {
      // Queued saves read live text, so subsequent requests can join the same write.
      const { request } = slot.queued
      if (request.discardGeneration !== incoming.discardGeneration) {
        // A discard invalidates the old request; retain the new request’s generation and intent.
        Object.assign(request, incoming)
        const nextPromise = guardGenerationOutcome(
          slot.queued.rawPromise,
          incoming.discardGeneration,
          incoming.trigger
        )
        slot.queued.promise = nextPromise
        slot.queued.statusPromise = undefined
        return { promise: slot.queued.promise, queued: slot.queued }
      }
      request.fallbackContent = incoming.fallbackContent
      request.requestedDirty ||= incoming.requestedDirty
      if (incoming.capturePreWriteLspSnapshot) {
        request.capturePreWriteLspSnapshot = incoming.capturePreWriteLspSnapshot
      }
      if (TRIGGER_RANK[incoming.trigger] >= TRIGGER_RANK[request.trigger]) {
        const preservedCapture = request.capturePreWriteLspSnapshot
        Object.assign(request, incoming, {
          requestedDirty: request.requestedDirty,
          capturePreWriteLspSnapshot: incoming.capturePreWriteLspSnapshot ?? preservedCapture
        })
      }
      return { promise: slot.queued.promise, queued: slot.queued }
    }
    const request = { ...incoming }
    const rawPromise = (slot?.running ?? Promise.resolve()).then(() => {
      const current = slots.get(key)
      if (current?.queued?.request === request) {
        current.running = running
        current.queued = undefined
      }
      return run(request)
    })
    const running = rawPromise.then(ignore, ignore)
    const promise = slot
      ? guardGenerationOutcome(rawPromise, incoming.discardGeneration, incoming.trigger)
      : rawPromise
    if (slot) {
      slot.queued = { request, rawPromise, promise }
    } else {
      slots.set(key, { running })
    }
    void running.then(() => {
      const current = slots.get(key)
      if (current?.running === running && !current.queued) {
        slots.delete(key)
      }
    })
    return slot ? { promise, queued: slot.queued } : { promise }
  }

  const enqueueOutcome = (key: string, incoming: EditorSaveRequest): Promise<EditorSaveOutcome> =>
    enqueueEntry(key, incoming).promise
  const enqueue = (key: string, incoming: EditorSaveRequest): Promise<EditorSaveResult> => {
    const entry = enqueueEntry(key, incoming)
    if (!entry.queued) {
      return entry.promise.then((outcome) => outcome.status)
    }
    entry.queued.statusPromise ??= entry.promise.then((outcome) => outcome.status)
    return entry.queued.statusPromise
  }

  const settle = async (key: string): Promise<void> => {
    const slot = slots.get(key)
    await (slot?.queued?.promise.then(ignore, ignore) ?? slot?.running)
  }

  return { enqueueOutcome, enqueue, settle, clear: () => slots.clear() }
}
