import type { InlineChatLineRange } from '../../shared/inline-chat/inline-chat-types'
import { computeSelectedLinesFingerprint } from './inline-chat-anchor-fingerprint'
import type { InlineChatCommitMetadata } from './inline-chat-anchor-git-commands'
import type { InlineChatPromoteUncommittedContext } from './inline-chat-anchor-resolver-hooks'
import type { AnchorMutationResult, InlineChatAnchorRecord } from './inline-chat-database-types'

export type InlineChatAnchorPromotedEvent = {
  kind: 'promoted'
  sourceAnchorId: string
  previousAnchorFilePath: string
  result: AnchorMutationResult
  originCommitSha: string
  repoCommonDirKey: string
  remoteKeys: string[]
}

export type InlineChatAnchorBaseAdvancedEvent = {
  kind: 'base-advanced'
  sourceAnchorId: string
  previousAnchorFilePath: string
  previousBaseCommitSha: string | null
  newBaseCommitSha: string
  result: AnchorMutationResult
  repoCommonDirKey: string
  remoteKeys: string[]
}

export type InlineChatAnchorOrphanedEvent = {
  kind: 'orphaned'
  anchorId: string
  anchorFilePath: string
  repoCommonDirKey: string
  remoteKeys: string[]
}

export type InlineChatUncommittedMutationEvent =
  | InlineChatAnchorPromotedEvent
  | InlineChatAnchorBaseAdvancedEvent
  | InlineChatAnchorOrphanedEvent

export type CreateUncommittedPromoterOptions = {
  onAnchorPromoted?: (event: InlineChatAnchorPromotedEvent) => void
  onAnchorMutated?: (event: InlineChatUncommittedMutationEvent) => void
  maxCommitScan?: number
  maxReflogEntries?: number
}

export type CommitMatchOutcome = {
  commitSha: string
  filePath: string
  range: InlineChatLineRange
  lines: readonly string[]
}

export type LiveMatchOutcome = {
  filePath: string
  range: InlineChatLineRange
  lines: readonly string[]
}

export type AnchorPromotionAction =
  | {
      kind: 'promote'
      anchor: InlineChatAnchorRecord
      match: CommitMatchOutcome
      commitMeta: InlineChatCommitMetadata | null
    }
  | {
      kind: 'advance-base'
      anchor: InlineChatAnchorRecord
      newBaseCommitSha: string
      match: LiveMatchOutcome
    }
  | {
      kind: 'orphan'
      anchor: InlineChatAnchorRecord
    }
  | { kind: 'keep-active'; anchor: InlineChatAnchorRecord; cacheable: boolean }

function computeShiftedMdBlockLines(
  anchor: InlineChatAnchorRecord,
  matchedStartLine: number
): { mdBlockStartLine?: number; mdBlockEndLine?: number } {
  const delta = matchedStartLine - anchor.startLine
  if (delta === 0 || anchor.mdBlockStartLine === null || anchor.mdBlockEndLine === null) {
    return {}
  }
  const mdBlockStartLine = Math.max(1, anchor.mdBlockStartLine + delta)
  const mdBlockEndLine = Math.max(mdBlockStartLine, anchor.mdBlockEndLine + delta)
  return { mdBlockStartLine, mdBlockEndLine }
}

function emitMutationEvent(
  options: CreateUncommittedPromoterOptions,
  event: InlineChatUncommittedMutationEvent
): void {
  if (event.kind === 'promoted') {
    options.onAnchorPromoted?.(event)
  }
  options.onAnchorMutated?.(event)
}

/** Apply a planned uncommitted anchor state transition atomically in SQLite and dispatch callbacks. */
export function applyUncommittedPromotionAction(
  context: InlineChatPromoteUncommittedContext,
  options: CreateUncommittedPromoterOptions,
  action: AnchorPromotionAction
): void {
  if (action.kind === 'keep-active' || !context.db.isOpen() || context.db.readOnly) {
    return
  }
  // Synchronous re-read before SQLite write rejects stale snapshots from concurrent resolves or manual reanchors.
  const current = context.db.getAnchorById(action.anchor.id)
  if (
    current === null ||
    current.anchorKind !== 'uncommitted' ||
    current.uncommittedState !== 'active' ||
    current.baseCommitSha !== action.anchor.baseCommitSha ||
    current.dedupKey !== action.anchor.dedupKey
  ) {
    return
  }
  if (action.kind === 'promote') {
    const { anchor, match, commitMeta } = action
    const refreshedFp = computeSelectedLinesFingerprint(
      match.lines,
      match.range.startLine,
      match.range.endLine
    )
    const result = context.db.promoteUncommittedAnchor({
      anchorId: anchor.id,
      originCommitSha: match.commitSha,
      originCommitSubject: commitMeta?.subject ?? null,
      originCommitTimestamp: commitMeta?.timestamp ?? null,
      anchorFilePath: match.filePath,
      startLine: match.range.startLine,
      startCol: match.range.startCol,
      endLine: match.range.endLine,
      endCol: match.range.endCol,
      ...computeShiftedMdBlockLines(anchor, match.range.startLine),
      ...(refreshedFp
        ? {
            contextBefore: refreshedFp.contextBefore,
            contextAfter: refreshedFp.contextAfter
          }
        : {}),
      remoteKeys: context.repoIdentity.remoteKeys
    })
    if (result) {
      emitMutationEvent(options, {
        kind: 'promoted',
        sourceAnchorId: anchor.id,
        previousAnchorFilePath: anchor.anchorFilePath,
        result,
        originCommitSha: result.anchor.originCommitSha ?? match.commitSha,
        repoCommonDirKey: result.anchor.repoCommonDirKey,
        remoteKeys: result.remoteKeys
      })
    }
    return
  }

  if (action.kind === 'advance-base') {
    const { anchor, newBaseCommitSha, match } = action
    const refreshedFp = computeSelectedLinesFingerprint(
      match.lines,
      match.range.startLine,
      match.range.endLine
    )
    const result = context.db.advanceUncommittedAnchorBase({
      anchorId: anchor.id,
      newBaseCommitSha,
      anchorFilePath: match.filePath,
      startLine: match.range.startLine,
      startCol: match.range.startCol,
      endLine: match.range.endLine,
      endCol: match.range.endCol,
      ...computeShiftedMdBlockLines(anchor, match.range.startLine),
      ...(refreshedFp
        ? {
            contextBefore: refreshedFp.contextBefore,
            contextAfter: refreshedFp.contextAfter
          }
        : {}),
      remoteKeys: context.repoIdentity.remoteKeys
    })
    if (result) {
      emitMutationEvent(options, {
        kind: 'base-advanced',
        sourceAnchorId: anchor.id,
        previousAnchorFilePath: anchor.anchorFilePath,
        previousBaseCommitSha: anchor.baseCommitSha,
        newBaseCommitSha,
        result,
        repoCommonDirKey: result.anchor.repoCommonDirKey,
        remoteKeys: result.remoteKeys
      })
    }
    return
  }

  const { anchor } = action
  const storedRemotes = context.db.getAnchorRemotes(anchor.id)
  if (context.db.markUncommittedAnchorOrphaned(anchor.id)) {
    emitMutationEvent(options, {
      kind: 'orphaned',
      anchorId: anchor.id,
      anchorFilePath: anchor.anchorFilePath,
      repoCommonDirKey: anchor.repoCommonDirKey,
      remoteKeys: storedRemotes.length > 0 ? storedRemotes : [...context.repoIdentity.remoteKeys]
    })
  }
}
