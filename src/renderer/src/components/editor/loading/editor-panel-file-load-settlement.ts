import type { Dispatch, SetStateAction } from 'react'
import { getOwnerChangedMessage } from '@/lib/editor/file-operations/editor-file-operation-provenance'
import type { RuntimeFileReadArgs } from '@/runtime/files/runtime-file-client-types'
import { useAppStore } from '@/store/index'
import { WORKTREE_OWNER_NOT_READY_ERROR, type FileContent } from './editor-panel-content-types'

/** Treat startup owner-resolution races as retryable owner-not-ready errors rather than terminal failures. */
export function normalizeStartupLoadFailureError(error: unknown): unknown {
  const message = error instanceof Error ? error.message : String(error)
  if (
    useAppStore.getState().startupWorktreeRefreshCompleted === false &&
    message === getOwnerChangedMessage()
  ) {
    return new Error(WORKTREE_OWNER_NOT_READY_ERROR)
  }
  return error
}

/** Retry an initial empty-tab load when startup catalog/pairing hydration settles mid-read without applying stale bytes. */
export function markStartupSettledProvenanceRetry(
  id: string,
  tabCurrent: () => boolean,
  acquisition: { provenance: { generation: { runtimePairingRevision?: number } } } | null,
  setFileContents: Dispatch<SetStateAction<Record<string, FileContent>>>
): void {
  const startupSettling =
    acquisition !== null &&
    (useAppStore.getState().startupWorktreeRefreshCompleted === false ||
      acquisition.provenance.generation.runtimePairingRevision === undefined)
  if (!startupSettling || !tabCurrent()) {
    return
  }
  setFileContents((prev) =>
    tabCurrent() && !prev[id]
      ? {
          ...prev,
          [id]: {
            content: '',
            isBinary: false,
            loadError: WORKTREE_OWNER_NOT_READY_ERROR
          }
        }
      : prev
  )
}

/** Renew a lapsed terminal-artifact grant on the tab and attach binary paging source metadata. */
export function finalizeLoadedEditorFileContent(
  id: string,
  readGrantId: string | undefined,
  readArgs: RuntimeFileReadArgs,
  result: FileContent
): FileContent {
  const servedGrantId = result.terminalArtifactGrantId
  const state = useAppStore.getState()
  const tabGrantId = state.openFiles.find((file) => file.id === id)?.terminalArtifactGrantId
  if (
    servedGrantId &&
    !result.readOnly &&
    tabGrantId === readGrantId &&
    tabGrantId &&
    servedGrantId !== tabGrantId
  ) {
    state.setTerminalArtifactGrant(id, servedGrantId)
  }
  const byteSource = result.isBinary
    ? servedGrantId
      ? { ...readArgs, terminalArtifactGrantId: servedGrantId }
      : readArgs
    : null
  return byteSource ? { ...result, byteSource } : result
}
