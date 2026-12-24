import { requestEditorSaveQuiesce } from '@/components/editor/autosave/editor-autosave'
import { flushSync } from 'react-dom'
import type { ReleaseHoldQueryResult } from '../../../../shared/window-ownership/window-ownership-contracts'

const HOLD_WATCHDOG_INITIAL_MS = 8_000
const HOLD_WATCHDOG_POLL_MS = 4_000
const HOLD_WATCHDOG_MAX_QUERIES = 12
const HOLD_WATCHDOG_MAX_CONSECUTIVE_ERRORS = 3

type Hold = {
  files: Set<string>
  releasesByFile: Map<string, () => void>
  watchdog?: ReturnType<typeof setTimeout>
  queries: number
  consecutiveErrors: number
}

const holds = new Map<string, Hold>()
const listeners = new Set<() => void>()
const notify = () => listeners.forEach((listener) => listener())

export function subscribeEditorTransfer(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function hasEditorTransferHold(transferId: string): boolean {
  return holds.has(transferId)
}

export function editorTransferHeld(fileId: string, transferId?: string): boolean {
  if (transferId !== undefined) {
    return holds.get(transferId)?.files.has(fileId) === true
  }
  for (const hold of holds.values()) {
    if (hold.files.has(fileId)) {
      return true
    }
  }
  return false
}

export function holdEditorTransfers(transferId: string, files: ReadonlySet<string>): boolean {
  if ([...files].some((id) => editorTransferHeld(id))) {
    return false
  }
  if (files.size) {
    holds.set(transferId, {
      files: new Set(files),
      releasesByFile: new Map(),
      queries: 0,
      consecutiveErrors: 0
    })
    flushSync(notify)
  }
  return true
}

export async function settleEditorTransferSaves(transferId: string): Promise<void> {
  const hold = holds.get(transferId)
  if (!hold) {
    return
  }
  await Promise.all(
    [...hold.files].map(async (fileId) => {
      const release = await requestEditorSaveQuiesce({ fileId, holdForTransfer: true })
      if (holds.get(transferId) === hold && hold.files.has(fileId)) {
        const prev = hold.releasesByFile.get(fileId)
        hold.releasesByFile.set(
          fileId,
          prev
            ? () => {
                prev()
                release()
              }
            : release
        )
      } else {
        release()
      }
    })
  )
}

export function releaseEditorTransferFiles(transferId: string, fileIds: ReadonlySet<string>): void {
  const hold = holds.get(transferId)
  if (!hold || fileIds.size === 0) {
    return
  }
  let changed = false
  for (const fileId of fileIds) {
    if (!hold.files.delete(fileId)) {
      continue
    }
    changed = true
    const release = hold.releasesByFile.get(fileId)
    if (release) {
      hold.releasesByFile.delete(fileId)
      release()
    }
  }
  if (hold.files.size === 0) {
    holds.delete(transferId)
    clearTimeout(hold.watchdog)
  }
  if (changed) {
    notify()
  }
}

export function releaseEditorTransfers(transferId?: string): void {
  for (const [id, hold] of holds) {
    if (transferId !== undefined && transferId !== id) {
      continue
    }
    holds.delete(id)
    clearTimeout(hold.watchdog)
    hold.releasesByFile.forEach((release) => release())
    hold.releasesByFile.clear()
    notify()
  }
}

/** Coordinate long-running release freezes with desktop settlement instead of unfreezing on a blind timer. */
export function watchEditorTransferSettlement(
  transferId: string,
  onSettled: (result: ReleaseHoldQueryResult) => void
): void {
  const hold = holds.get(transferId)
  if (!hold) {
    return
  }
  clearTimeout(hold.watchdog)
  const schedule = (delayMs: number): void => {
    hold.watchdog = setTimeout(() => {
      if (holds.get(transferId) !== hold) {
        return
      }
      const query =
        typeof window !== 'undefined' ? window.api?.ownership?.queryOrCancelRelease : undefined
      if (!query) {
        return
      }
      hold.queries += 1
      const cancelIfStuck = hold.queries >= HOLD_WATCHDOG_MAX_QUERIES
      void Promise.resolve(
        query({ transferId, ...(cancelIfStuck ? { cancelIfStuck: true } : {}) })
      ).then(
        (result) => {
          if (holds.get(transferId) !== hold) {
            return
          }
          hold.consecutiveErrors = 0
          if (result.status === 'in-progress' && !cancelIfStuck) {
            schedule(HOLD_WATCHDOG_POLL_MS)
            return
          }
          onSettled(result.status === 'in-progress' ? { status: 'unconfirmed' } : result)
        },
        () => {
          if (holds.get(transferId) !== hold) {
            return
          }
          hold.consecutiveErrors += 1
          if (!cancelIfStuck && hold.consecutiveErrors < HOLD_WATCHDOG_MAX_CONSECUTIVE_ERRORS) {
            schedule(HOLD_WATCHDOG_POLL_MS)
            return
          }
          onSettled({ status: 'unconfirmed' })
        }
      )
    }, delayMs)
  }
  schedule(HOLD_WATCHDOG_INITIAL_MS)
}
