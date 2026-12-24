import { parseExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import { isRuntimeHostContactRevoked } from '../../../../../shared/remote-runtime/host-status/runtime-host-status'
import { resolveOwnerOnHost } from '@/lib/workspace/ownership/workspace-copy-owner'
import { isRemovedRuntimeEnvironmentId } from '@/store/host-catalog/removed-runtime-host-rows'
import {
  diffCommentOwnerKey,
  readOwnedDiffComments,
  selectDiffCommentView,
  type DiffCommentOwner
} from '@/store/slices/diff-comments/diff-comment-owner'
import type { AppState } from '@/store/types'
import {
  hasCurrentWindowShareForDisplay,
  resolveWindowDisplayForDiffCommentOwner,
  sameNoteDisplay,
  type NoteOwnerDisplay
} from '../note-source/note-source-display'

export function resolveWindowNoteOwner(
  state: AppState,
  display: NoteOwnerDisplay,
  ownerKey?: string
): DiffCommentOwner | null {
  const { hostId, workspaceKey } = display
  const host = parseExecutionHostId(hostId)
  if (!host || !hasCurrentWindowShareForDisplay(display)) {
    return null
  }
  let owner: DiffCommentOwner | null
  if (host.kind === 'runtime') {
    if (
      isRemovedRuntimeEnvironmentId(host.environmentId, state.removedRuntimeEnvironmentIds) ||
      isRuntimeHostContactRevoked(state.runtimeStatusByEnvironmentId?.get(host.environmentId))
    ) {
      return null
    }
    owner = selectDiffCommentView(state, workspaceKey, {
      runtimeEnvironmentId: host.environmentId
    }).owner
  } else {
    const match = resolveOwnerOnHost(state, workspaceKey, hostId)
    if (match.kind !== 'resolved') {
      return null
    }
    owner = { kind: 'worktree', worktreeId: workspaceKey, authority: match.owner }
  }
  if (!owner || (ownerKey !== undefined && diffCommentOwnerKey(owner) !== ownerKey)) {
    return null
  }
  const resolved = resolveWindowDisplayForDiffCommentOwner(owner)
  if (!resolved.ok || !sameNoteDisplay(resolved.display, display)) {
    return null
  }
  return readOwnedDiffComments(state, owner) ? owner : null
}
