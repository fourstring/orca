import {
  flushClosingEditorBuffers,
  flushEditorFrames,
  hasEditorFrameFlush
} from '@/components/editor/save/flush/editor-pending-flush'
import {
  flushNativeChatComposerDrafts,
  nativeChatComposerDraftWritesSettled
} from '@/components/native-chat/drafts/native-chat-composer-draft-persistence'
import { useAppStore } from '@/store/index'
import {
  editorIntentsUnsettled,
  waitForEditorIntents,
  type EditorReleaseScope
} from '@/store/slices/editor/tabs/editor-preview-protection'
import type { WorkspaceIdentity } from '../../../../shared/window-ownership/window-claims'
import {
  beginEditorDeparture,
  buildReleaseEditorDrafts,
  captureDepartureVersion,
  editorReleaseFileIds
} from './editor-release-scope'
import { submitReleaseDraftsForAcceptance } from './editor-release-draft-accept'
import { settleEditorTransferSaves } from './editor-transfer-hold'

/**
 * Flush drafts for departing workspaces without letting a slow async lane starve the session write (F2):
 * 1. Flush synchronous editor buffers and start the session write immediately.
 * 2. In parallel, flush async editor frames, saves, chat drafts, and intents, then request desktop acceptance.
 */
export function flushReleaseDrafts(
  scope: EditorReleaseScope,
  workspaces: readonly WorkspaceIdentity[],
  transferId: string,
  budgetMs: number,
  flushPendingSessionWrite: () => Promise<void>
): {
  readonly promise: Promise<void>
  readonly pendingLabels: () => string[]
  readonly hasFailed: () => boolean
} {
  const pending = new Set<string>()
  let failed = !beginEditorDeparture(useAppStore.getState(), scope, transferId)
  const track = (label: string, work: Promise<unknown>): Promise<void> => {
    pending.add(label)
    return work.then(
      (result) => {
        if (result === false) {
          failed = true
        }
        pending.delete(label)
      },
      () => {
        failed = true
        pending.delete(label)
      }
    )
  }

  const state = useAppStore.getState()
  const fileIds = editorReleaseFileIds(state, scope)
  if (fileIds.length > 0) {
    failed ||= !flushClosingEditorBuffers(state, fileIds)
  }
  try {
    flushNativeChatComposerDrafts()
  } catch {
    failed = true
  }

  let stillCurrent = captureDepartureVersion(useAppStore.getState(), fileIds)
  const lanes: Promise<void>[] = [
    track('session-write', flushPendingSessionWrite()),
    track('editor-saves', settleEditorTransferSaves(transferId))
  ]

  const frameFileIds = fileIds.filter((fileId) =>
    hasEditorFrameFlush(useAppStore.getState(), fileId)
  )
  if (frameFileIds.length > 0) {
    lanes.push(
      track(
        'editor-frames',
        Promise.all(
          frameFileIds.map((fileId) => flushEditorFrames(useAppStore.getState(), fileId))
        ).then(async (results) => {
          failed ||= !flushClosingEditorBuffers(useAppStore.getState(), frameFileIds)
          stillCurrent = captureDepartureVersion(useAppStore.getState(), fileIds)
          await flushPendingSessionWrite()
          return results.every(Boolean)
        })
      )
    )
  }

  lanes.push(track('chat-drafts', nativeChatComposerDraftWritesSettled()))
  lanes.push(track('editor-intents', waitForEditorIntents(scope, budgetMs)))

  return {
    promise: Promise.allSettled(lanes).then(async () => {
      if (!failed && stillCurrent(useAppStore.getState()) && !editorIntentsUnsettled(scope)) {
        await submitReleaseDraftsForAcceptance({
          readState: () => useAppStore.getState(),
          build: (current) => buildReleaseEditorDrafts(current, scope, workspaces),
          transferId,
          stillCurrent,
          hasFailed: () => failed,
          markFailed: () => {
            failed = true
          },
          track
        })
      }
    }),
    pendingLabels: () => [...pending],
    hasFailed: () => failed || !stillCurrent(useAppStore.getState())
  }
}
