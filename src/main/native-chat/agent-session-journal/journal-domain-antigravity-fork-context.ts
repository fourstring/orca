// Indexed SQL read of Antigravity turn-end and turn-ordinal metadata for sparse fork boundaries.

import type { AgentJournalRenderItem } from '../../../shared/agent-session/journal/agent-session-journal-types'
import { readAgentJournalTurn } from '../../../shared/agent-session/lifecycle/records/agent-session-turn-record'
import type { SqliteRow } from '../../sqlite/sqlite-statement'
import type { JournalSqlScope } from './journal-sql-scope'

export type JournalAntigravityForkContext = {
  turnEndItemId: string
  turnEndText: string
  rootUserTurnOrdinal: number
  subTurnOrdinal: number
  openerUserText: string
  /** True when the turn's opener/ordinal matched cleanly and is safe for Tier 3 alignment. */
  fingerprintValid: boolean
}

function extractMessageText(item: AgentJournalRenderItem): string {
  if (item.body.kind !== 'message') {
    return ''
  }
  return item.body.blocks.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n')
}

export function readJournalDomainAntigravityForkContext(input: {
  scope: JournalSqlScope
  floor: number
  selected: SqliteRow
  rootItem: AgentJournalRenderItem | undefined
  next: SqliteRow | undefined
}): JournalAntigravityForkContext | null {
  const { scope, floor, selected, rootItem, next } = input
  const { db, prefix } = scope
  const selPos = [
    Number(selected.sequence),
    Number(selected.sequence_index),
    Number(selected.ordinal)
  ]
  const nextBounds = next
    ? [Number(next.sequence), Number(next.sequence_index), Number(next.ordinal)]
    : null

  const turnEndRow = db
    .prepare(
      `SELECT item_id, payload_json
      FROM journal_items INDEXED BY journal_items_root_position
      WHERE session_id=? AND epoch=? AND hidden=0 AND root=1
        AND kind='message' AND message_role='assistant' AND sequence>?
        AND (sequence,sequence_index,ordinal)>=(?,?,?)
        ${nextBounds ? 'AND (sequence,sequence_index,ordinal)<(?,?,?)' : ''}
      ORDER BY sequence DESC, sequence_index DESC, ordinal DESC LIMIT 1`
    )
    .get(...prefix, floor, ...selPos, ...(nextBounds ?? []))
  if (!turnEndRow) {
    return null
  }
  scope.examined(turnEndRow)
  const turnEndItem = scope.decode<AgentJournalRenderItem>(turnEndRow.payload_json)
  const turnEndText = extractMessageText(turnEndItem)

  const turn = rootItem ? readAgentJournalTurn(rootItem.body) : null
  const openerItemId = turn?.userItemId
  const isUnpromptedTurn = Boolean(rootItem && openerItemId === rootItem.itemId)

  const boundaryRows = db
    .prepare(
      `SELECT item_id, turn_marker, opener_item_id
      FROM journal_items INDEXED BY journal_items_root_position
      WHERE session_id=? AND epoch=? AND hidden=0 AND root=1 AND sequence>?
        AND (sequence,sequence_index,ordinal)<=(?,?,?)
        AND (
          (turn_marker=1 AND opener_item_id=item_id)
          OR (
            kind='message' AND message_role='user'
            AND (turn_scope_kind IS NULL OR turn_scope_kind<>'turn')
            AND NOT EXISTS(
              SELECT 1 FROM json_each(payload_json,'$.body.blocks') block
              WHERE json_extract(block.value,'$.type')='tool-result'
            )
            AND NOT EXISTS(
              SELECT 1 FROM journal_submission_attempts send
              WHERE send.session_id=journal_items.session_id
                AND send.epoch=journal_items.epoch
                AND send.current=1
                AND send.item_id=journal_items.item_id
                AND (
                  send.dispatch_state='rejected'
                  OR (
                    send.dispatch_state='pending'
                    AND json_extract(send.payload_json,'$.handoverRecorded')=1
                    AND json_extract(send.payload_json,'$.handedOverAt') IS NULL
                  )
                )
            )
          )
        )
      ORDER BY sequence, sequence_index, ordinal`
    )
    .all(...prefix, floor, ...selPos)

  let rootUserTurnOrdinal = 0
  let subTurnOrdinal = 0
  let lastUserItemId: string | null = null
  for (const row of boundaryRows) {
    scope.examined(row)
    const rowItemId = String(row.item_id)
    if (Number(row.turn_marker) === 1 && row.opener_item_id === rowItemId) {
      subTurnOrdinal += 1
      if (isUnpromptedTurn && rootItem && rowItemId === rootItem.itemId) {
        break
      }
      continue
    }
    rootUserTurnOrdinal += 1
    subTurnOrdinal = 0
    lastUserItemId = rowItemId
    if (!isUnpromptedTurn && openerItemId !== undefined && rowItemId === openerItemId) {
      break
    }
  }

  let openerUserText = ''
  if (lastUserItemId !== null) {
    const openerRow = db
      .prepare(
        `SELECT payload_json FROM journal_items
        WHERE session_id=? AND epoch=? AND item_id=? AND hidden=0 AND sequence>?`
      )
      .get(...prefix, lastUserItemId, floor)
    if (openerRow) {
      scope.examined(openerRow)
      openerUserText = extractMessageText(
        scope.decode<AgentJournalRenderItem>(openerRow.payload_json)
      )
    }
  }

  const fingerprintValid = isUnpromptedTurn
    ? subTurnOrdinal >= 1
    : lastUserItemId !== null &&
      rootUserTurnOrdinal >= 1 &&
      (openerItemId === undefined || lastUserItemId === openerItemId)

  return {
    turnEndItemId: turnEndItem.itemId,
    turnEndText,
    rootUserTurnOrdinal,
    subTurnOrdinal: isUnpromptedTurn ? subTurnOrdinal : 0,
    openerUserText,
    fingerprintValid
  }
}
