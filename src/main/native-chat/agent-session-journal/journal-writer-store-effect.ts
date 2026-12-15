import { writeDeletedChat } from './journal-deleted-chats'
import type Database from '../../sqlite/sync-database'
import type { SqliteRow } from '../../sqlite/sqlite-statement'
import {
  advanceCleanRecordSnapshotStamp,
  getRecordCorruptionSnapshot,
  readSqliteTableSnapshotStamp
} from '../../runtime/agent-session/records/agent-session-background-meta'
import { AMBIGUOUS_AGENT_SESSION_RECORD_SQL } from '../../runtime/agent-session/records/agent-session-records-changed'
import { writeAgentSessionStoreRows } from '../../runtime/agent-session/records/agent-session-record-rows'
import { advanceNonTabSnapshotTotalChanges } from '../../runtime/agent-session/records/agent-session-tab-index-holds'
import type {
  JournalWriterEffect,
  JournalWriterStoreResult,
  JournalWriterCoordinate
} from './journal-writer-effects'
import type { JournalRow } from './durable-rows/journal-row-schema'
import { advanceCleanOperationSnapshotStamp } from './journal-writer-operation-expiry'
import { resolveJournalWriterStoreMutation } from './journal-writer-store-mutation'
import { commitAgentSessionPublicationFence } from '../../runtime/agent-session/agent-session-publication-fence'
import { markJournalChatForgotten } from './journal-forgotten-chats'
import { absorbForgottenJournalLegacyChat } from './database/journal-legacy-compare'
import { forgetJournalConnectorReplies } from './connector-replies/journal-connector-replies'

/** Loads only the targeted record rows using indexed TEXT+BLOB key seeks without scanning the table. */
function loadTargetedAgentSessionRecordRows(
  db: Database.Database,
  selectColumns: string,
  onRow: (row: SqliteRow) => void,
  recordIds: readonly string[],
  identity: { adoptedNativeId?: string; missingPermission?: boolean }
): void {
  const seenRowids = new Set<string>()
  const collected: SqliteRow[] = []
  const addRows = (rows: readonly SqliteRow[]) => {
    for (const row of rows) {
      const key = String(row.rowid ?? '')
      if (!seenRowids.has(key)) {
        seenRowids.add(key)
        collected.push(row)
      }
    }
  }
  const uniqueIds = [...new Set(recordIds)]
  for (let start = 0; start < uniqueIds.length; start += 200) {
    const params = uniqueIds
      .slice(start, start + 200)
      .flatMap((id) => [id, Buffer.from(id, 'utf8')])
    addRows(
      db
        .prepare(
          `SELECT ${selectColumns} FROM agent_session_records WHERE session_id IN (${params.map(() => '?').join(',')}) ORDER BY rowid`
        )
        .all(...params)
    )
  }
  if (identity.adoptedNativeId !== undefined) {
    addRows(
      db
        .prepare(
          `SELECT ${selectColumns} FROM agent_session_records WHERE adopted_native_id = ? ORDER BY rowid`
        )
        .all(identity.adoptedNativeId)
    )
  }
  if (identity.missingPermission) {
    const sql = `SELECT ${selectColumns} FROM agent_session_records WHERE CASE WHEN NOT (${AMBIGUOUS_AGENT_SESSION_RECORD_SQL}) THEN json_type(record_json,'$.permissionMode') IS NULL ELSE 0 END ORDER BY rowid`
    addRows(db.prepare(sql).all())
  }
  if (
    (identity.adoptedNativeId !== undefined || identity.missingPermission) &&
    getRecordCorruptionSnapshot(db).hasNonTextSessionIds
  ) {
    addRows(
      db
        .prepare(
          `SELECT ${selectColumns} FROM agent_session_records WHERE typeof(session_id) != 'text' ORDER BY rowid`
        )
        .all()
    )
  }
  collected.sort((left, right) => {
    const a = BigInt(String(left.rowid ?? '0'))
    const b = BigInt(String(right.rowid ?? '0'))
    return a < b ? -1 : a > b ? 1 : 0
  })
  for (const row of collected) {
    onRow(row)
  }
}

export function applyJournalWriterStoreEffect(
  db: Database.Database,
  effect: Extract<JournalWriterEffect, { kind: 'store' }>,
  rows: readonly (JournalRow | JournalWriterCoordinate)[] = []
): JournalWriterStoreResult {
  const resolved = resolveJournalWriterStoreMutation(
    db,
    effect.mutation.input,
    effect.mutation.at,
    rows
      .flatMap((row) =>
        'planApprovalMode' in row && row.planApprovalMode ? [row.planApprovalMode] : []
      )
      .at(-1),
    effect.mutation.runtime,
    loadTargetedAgentSessionRecordRows
  )
  const input = effect.mutation.input
  const priorTabs = readSqliteTableSnapshotStamp(db, 'tabs')
  const priorRecords = readSqliteTableSnapshotStamp(db, 'records')
  const priorOps = readSqliteTableSnapshotStamp(db, 'operations')
  if (input.kind === 'command' && input.command.kind === 'tab-visibility') {
    commitAgentSessionPublicationFence(input.command.writerFence)
  }
  writeAgentSessionStoreRows(db, resolved.writes)
  const tabStampBase =
    resolved.writes.sessionTabs === null ? priorTabs : readSqliteTableSnapshotStamp(db, 'tabs')
  const forgotten =
    input.kind === 'command' && resolved.value === true
      ? input.command.kind === 'forget-idle'
        ? [input.command.sessionId]
        : input.command.kind === 'forget-chat'
          ? input.command.sessionIds
          : []
      : []
  for (const sessionId of forgotten) {
    markJournalChatForgotten(db, sessionId)
    absorbForgottenJournalLegacyChat(db, sessionId)
    // Its connector requests are owed an outcome still: the chat no longer has them.
    forgetJournalConnectorReplies(db, sessionId, Date.now())
  }
  if (input.kind === 'command' && input.command.kind === 'forget-chat' && resolved.value === true) {
    // In the deletion's own transaction: nothing can see the records gone without the tombstone.
    const { chatId, sessionIds, conversations } = input.command
    writeDeletedChat(db, { chatId, sessionIds: [...sessionIds], conversations: [...conversations] })
  }
  advanceNonTabSnapshotTotalChanges(db, tabStampBase)
  advanceCleanRecordSnapshotStamp(db, priorRecords)
  advanceCleanOperationSnapshotStamp(db, priorOps)
  return {
    kind: 'store',
    disposition: resolved.changed ? 'applied' : 'noop',
    writes: resolved.acknowledged,
    value: resolved.value
  }
}
