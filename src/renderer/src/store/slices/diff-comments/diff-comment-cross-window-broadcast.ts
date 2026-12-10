import { authorityKey } from '../../../../../shared/execution-host/host-authority'
import type { DiffComment } from '../../../../../shared/file-review/diff-comment-types'
import { DIFF_COMMENTS_SYNCED_TOPIC } from '../../../../../shared/multi-window/window-bus-protocol'
import { emitWindowEvent, type WindowBusClient } from '@/window-bus/window-bus-client'
import type { DiffCommentOwner } from './diff-comment-owner'

export type SerializedDiffCommentOwner =
  | { readonly kind: 'worktree'; readonly worktreeId: string; readonly authorityKey: string }
  | {
      readonly kind: 'folder'
      readonly worktreeId: string
      readonly executionHostId: string
      readonly runtimeEnvironmentId: string | null
    }

export type SerializedDiffCommentsSyncedPayload = {
  readonly owner: SerializedDiffCommentOwner
  readonly comments: readonly DiffComment[]
}

export function serializeDiffCommentOwner(owner: DiffCommentOwner): SerializedDiffCommentOwner {
  return owner.kind === 'folder'
    ? {
        kind: 'folder',
        worktreeId: owner.worktreeId,
        executionHostId: owner.executionHostId,
        runtimeEnvironmentId: owner.runtimeEnvironmentId
      }
    : {
        kind: 'worktree',
        worktreeId: owner.worktreeId,
        authorityKey: authorityKey(owner.authority)
      }
}

export function broadcastDiffCommentsSynced(
  owner: DiffCommentOwner,
  comments: readonly DiffComment[],
  client?: WindowBusClient
): void {
  if (
    !client &&
    (typeof window === 'undefined' || typeof window.api?.windows?.busPost !== 'function')
  ) {
    return
  }
  const payload: SerializedDiffCommentsSyncedPayload = {
    owner: serializeDiffCommentOwner(owner),
    comments
  }
  const target = { kind: 'broadcast' as const, excludeSelf: true }
  if (client) {
    client.emitWindowEvent(target, DIFF_COMMENTS_SYNCED_TOPIC, payload)
  } else {
    emitWindowEvent(target, DIFF_COMMENTS_SYNCED_TOPIC, payload)
  }
}
