import { createHash } from 'node:crypto'
import type { InlineChatDedupKeyInput } from './inline-chat-database-types'

export const MAX_TRUNK_TRACKING_ROWS_PER_ANCHOR_STORE = 8

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** Unique non-colliding dedup_key assigned to orphaned uncommitted anchors so active creates never attach onto them. */
export function computeOrphanedAnchorDedupKey(anchorId: string): string {
  return sha256Hex(JSON.stringify(['orphaned', anchorId]))
}

export function computeInlineChatDedupKey(input: InlineChatDedupKeyInput): string {
  const commitOrBase =
    input.anchorKind === 'commit'
      ? input.originCommitSha
      : input.anchorKind === 'uncommitted'
        ? input.baseCommitSha
        : null
  const visibleTextHash =
    input.selectedVisibleText === null ? null : sha256Hex(input.selectedVisibleText)
  const rangeKey = `${input.startLine}:${input.startCol}-${input.endLine}:${input.endCol}`
  // JSON array serialization prevents delimiter collisions when paths or keys contain '|'.
  // Commit anchors stay exact 8-tuple (Spec §3.3); uncommitted/folder anchors include content/source discriminators.
  const fields: (string | number | null)[] = [
    input.repoCommonDirKey,
    input.anchorKind,
    commitOrBase,
    input.ownerWorktreeKey,
    input.anchorFilePath,
    rangeKey,
    visibleTextHash,
    input.visibleTextOccurrence
  ]
  if (input.anchorKind === 'uncommitted') {
    fields.push(input.uncommittedSource ?? null, input.selectedLinesSha256 ?? '')
  } else if (input.anchorKind === 'folder') {
    fields.push(input.selectedLinesSha256 ?? '')
  }
  return sha256Hex(JSON.stringify(fields))
}
