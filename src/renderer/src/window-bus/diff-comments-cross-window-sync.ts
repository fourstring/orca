import { structuralValuesEqual } from '../../../shared/collections/structural-value-equality'
import { parseExecutionHostId } from '../../../shared/execution-host/execution-host'
import { parseHostAuthorityKey } from '../../../shared/execution-host/host-authority'
import { DiffCommentSchema } from '../../../shared/file-review/diff-comment-schema'
import type { DiffComment } from '../../../shared/file-review/diff-comment-types'
import { DIFF_COMMENTS_SYNCED_TOPIC } from '../../../shared/multi-window/window-bus-protocol'
import { useAppStore } from '@/store/index'
import type { DiffCommentOwner } from '@/store/slices/diff-comments/diff-comment-owner'
import {
  hasPendingDiffCommentWrite,
  mutateDiffComments,
  normalizeDiffComment
} from '@/store/slices/diff-comments/diff-comment-persistence'
import { subscribeWindowEvent, type WindowBusClient } from './window-bus-client'
import { isRecord } from './window-bus-wire'

export type ParsedDiffCommentsSyncedPayload = {
  readonly owner: DiffCommentOwner
  readonly comments: DiffComment[]
}

function parseSerializedDiffCommentOwner(raw: unknown): DiffCommentOwner | null {
  if (!isRecord(raw) || typeof raw.worktreeId !== 'string' || raw.worktreeId.length === 0) {
    return null
  }
  if (raw.kind === 'folder') {
    const host =
      typeof raw.executionHostId === 'string' ? parseExecutionHostId(raw.executionHostId) : null
    if (!host) {
      return null
    }
    if (raw.runtimeEnvironmentId !== null && typeof raw.runtimeEnvironmentId !== 'string') {
      return null
    }
    return {
      kind: 'folder',
      worktreeId: raw.worktreeId,
      executionHostId: host.id,
      runtimeEnvironmentId: raw.runtimeEnvironmentId
    }
  }
  if (raw.kind === 'worktree' && typeof raw.authorityKey === 'string') {
    const authority = parseHostAuthorityKey(raw.authorityKey)
    return authority ? { kind: 'worktree', worktreeId: raw.worktreeId, authority } : null
  }
  return null
}

export function parseDiffCommentsSyncedPayload(
  raw: unknown
): ParsedDiffCommentsSyncedPayload | null {
  if (!isRecord(raw) || !Array.isArray(raw.comments)) {
    return null
  }
  const owner = parseSerializedDiffCommentOwner(raw.owner)
  if (!owner) {
    return null
  }
  const comments: DiffComment[] = []
  for (const item of raw.comments) {
    const parsed = DiffCommentSchema.safeParse(item)
    if (!parsed.success) {
      return null
    }
    comments.push(normalizeDiffComment(parsed.data))
  }
  return { owner, comments }
}

export function applySyncedDiffComments(
  owner: DiffCommentOwner,
  comments: readonly DiffComment[]
): boolean {
  // Let an in-flight local write finish and converge through the host's 3-way merge instead of clobbering it.
  if (hasPendingDiffCommentWrite(owner)) {
    return false
  }
  const normalized = comments.map(normalizeDiffComment)
  const mutation = mutateDiffComments(useAppStore.setState, owner, (existing) => {
    const currentNormalized = existing.map(normalizeDiffComment)
    return structuralValuesEqual(currentNormalized, normalized) ? null : normalized
  })
  return mutation !== null
}

export function startCrossWindowDiffCommentsSync(client?: WindowBusClient): () => void {
  const onEvent = (raw: unknown): void => {
    const parsed = parseDiffCommentsSyncedPayload(raw)
    if (parsed) {
      applySyncedDiffComments(parsed.owner, parsed.comments)
    }
  }
  return client
    ? client.subscribeWindowEvent(DIFF_COMMENTS_SYNCED_TOPIC, onEvent)
    : subscribeWindowEvent(DIFF_COMMENTS_SYNCED_TOPIC, onEvent)
}
