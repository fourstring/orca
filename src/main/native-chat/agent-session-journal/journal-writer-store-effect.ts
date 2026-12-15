import { writeDeletedChat } from './journal-deleted-chats'
import Database from '../../sqlite/sync-database'
import { sqliteSchemaAccess } from '../../sqlite/sqlite-schema-write-floor'
import { readInlineChatFileIdentity } from '../../inline-chat/db-worker/inline-chat-db-worker-store-registry'
import {
  INLINE_CHAT_MIGRATIONS,
  readDbCreatedAt
} from '../../inline-chat/inline-chat-database-schema'
import { selectThreadBySessionId } from '../../inline-chat/inline-chat-database-queries'
import {
  DeleteAdmission,
  matchesInlineChatTarget,
  type AgentSessionChatForget,
  type AgentSessionInlineChatCommitGuard
} from '../../runtime/agent-session/records/agent-session-record-forget'
import {
  registerJournalBatchAdmissionFence,
  registerJournalBatchPublicationFence,
  reserveJournalBatchDatabase
} from './journal-sql-batch'
import type { SqliteRow } from '../../sqlite/sqlite-statement'
import {
  advanceCleanRecordSnapshotStamp,
  getRecordCorruptionSnapshot,
  inspectConservativeRowClearSuccessors,
  isRecordCorruptionSnapshotStale,
  readSqliteTableSnapshotStamp
} from '../../runtime/agent-session/records/agent-session-background-meta'
import { AMBIGUOUS_AGENT_SESSION_RECORD_SQL } from '../../runtime/agent-session/records/agent-session-records-changed'
import {
  AGENT_SESSION_RECORD_SELECT_COLUMNS,
  loadSelectedAgentSessionRecordRow,
  refreshRecordCorruptionSnapshot,
  writeAgentSessionStoreRows
} from '../../runtime/agent-session/records/agent-session-record-rows'
import { collectUnreadableLineage } from '../../runtime/agent-session/records/agent-session-record-lineage'
import { clearSuccessor } from '../../runtime/agent-session/records/agent-session-sender-identity-revision'
import type { AgentSessionStoreState } from '../../runtime/agent-session/records/agent-session-store-state'
import {
  advanceNonTabSnapshotTotalChanges,
  loadAgentSessionStoreTabsWithStatus
} from '../../runtime/agent-session/records/agent-session-tab-index-holds'
import {
  authoritativeSessionTabsAck,
  buildAcknowledgedStoreRows,
  emptyJournalWriterStoreRows
} from './journal-writer-store-row-changes'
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
  state: AgentSessionStoreState,
  recordIds: readonly string[],
  identity: { adoptedNativeId?: string; missingPermission?: boolean } = {}
): void {
  const selectColumns = AGENT_SESSION_RECORD_SELECT_COLUMNS
  const collected = new Map<string, SqliteRow>()
  const addRows = (rows: readonly SqliteRow[]) =>
    rows.forEach((row) => collected.set(String(row.rowid), row))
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
  const ordered = [...collected.values()].sort((left, right) => {
    const a = BigInt(String(left.rowid ?? '0'))
    const b = BigInt(String(right.rowid ?? '0'))
    return a < b ? -1 : a > b ? 1 : 0
  })
  const collectLineage = collectUnreadableLineage()
  for (const row of ordered) {
    const id = loadSelectedAgentSessionRecordRow(state, row, false)
    collectLineage(state, id, inspectConservativeRowClearSuccessors(db, row))
  }
}

const SINGLE_SESSION_CLEAR_PREDECESSOR_SQL = `SELECT 1 FROM agent_session_records
  WHERE CASE WHEN json_valid(record_json) THEN json_extract(record_json, '$.conversationCommand.replacementSessionId') END = ?1
  AND NOT (session_id = ?1 AND typeof(session_id) = 'text' AND CAST(session_id AS BLOB) = CAST(?1 AS BLOB)) LIMIT 1`

function hasSingleSessionClearConflict(
  db: Database.Database,
  state: AgentSessionStoreState,
  sessionIds: readonly string[]
): boolean {
  if (sessionIds.length !== 1) {
    return true
  }
  const targetId = sessionIds[0]!
  if (
    clearSuccessor(state.records.get(targetId)) !== null ||
    db.prepare(SINGLE_SESSION_CLEAR_PREDECESSOR_SQL).get(targetId) !== undefined
  ) {
    return true
  }
  const snapshot = getRecordCorruptionSnapshot(db)
  return snapshot.hasUnparseableRecords || snapshot.hiddenClearSuccessors.has(targetId)
}

function reserveInlineChatDeletion(
  domain: Database.Database,
  guard: AgentSessionInlineChatCommitGuard,
  forget: AgentSessionChatForget
): boolean {
  const { admissionFence, dbPath, expectedFileIdentity, targetSessionId } = guard
  if (
    !matchesInlineChatTarget(guard, forget) ||
    typeof dbPath !== 'string' ||
    !dbPath.trim() ||
    dbPath.includes('\0') ||
    dbPath.startsWith(':memory:') ||
    (admissionFence && Atomics.load(admissionFence, 0) !== DeleteAdmission.open)
  ) {
    return false
  }
  try {
    return reserveJournalBatchDatabase(
      domain,
      dbPath,
      () => new Database(dbPath, { timeout: 250, fileMustExist: true }),
      (inlineDb) => {
        if (expectedFileIdentity) {
          const file = readInlineChatFileIdentity(dbPath)
          if (!file.exists || file.identity !== expectedFileIdentity) {
            return false
          }
        }
        const version = INLINE_CHAT_MIGRATIONS.length
        if (
          sqliteSchemaAccess(inlineDb, version) !== 'current' ||
          inlineDb
            .prepare("SELECT 1 FROM schema_meta WHERE key='write_floor' AND value > ?")
            .get(version) ||
          readDbCreatedAt(inlineDb) !== guard.expectedDbCreatedAt
        ) {
          return false
        }
        inlineDb.prepare('UPDATE schema_meta SET value = value WHERE 0').run()
        const thread = selectThreadBySessionId(inlineDb, targetSessionId)
        const matches =
          guard.mode === 'absent'
            ? thread === null
            : thread !== null &&
              thread.id === guard.expectedThreadId &&
              thread.anchorId === guard.expectedAnchorId &&
              thread.sessionId === targetSessionId
        return (
          matches && (!admissionFence || registerJournalBatchAdmissionFence(domain, admissionFence))
        )
      }
    )
  } catch {
    return false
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
    loadTargetedAgentSessionRecordRows,
    hasSingleSessionClearConflict
  )
  const input = effect.mutation.input
  if (
    input.kind === 'command' &&
    input.command.kind === 'forget-chat' &&
    input.command.inlineChatGuard &&
    resolved.value === true &&
    !reserveInlineChatDeletion(db, input.command.inlineChatGuard, input.command)
  ) {
    const writes = emptyJournalWriterStoreRows()
    return { kind: 'store', disposition: 'noop', writes, value: false }
  }
  const priorTabs = readSqliteTableSnapshotStamp(db, 'tabs')
  const priorRecords = readSqliteTableSnapshotStamp(db, 'records')
  const recordsStale = isRecordCorruptionSnapshotStale(db, priorRecords)
  const priorOps = readSqliteTableSnapshotStamp(db, 'operations')
  if (
    input.kind === 'command' &&
    input.command.kind === 'tab-visibility' &&
    !registerJournalBatchPublicationFence(db, input.command.writerFence)
  ) {
    commitAgentSessionPublicationFence(input.command.writerFence)
  }
  writeAgentSessionStoreRows(db, resolved.writes)
  const acknowledgement = resolved.acknowledgement
  if (
    resolved.writes.sessionTabs !== null ||
    (recordsStale && acknowledgement.authoritativeSessionTabs === null)
  ) {
    acknowledgement.authoritativeSessionTabs = authoritativeSessionTabsAck(
      loadAgentSessionStoreTabsWithStatus(db)
    )
  }
  const { authoritativeSessionTabs: tabs, draft, recordIds } = acknowledgement
  if (tabs) {
    const targeted = new Set(recordIds)
    const owners = new Set([...tabs.tabs.map((tab) => tab.sessionId), ...(tabs.background ?? [])])
    const additional = [...owners].filter((id) => !targeted.has(id))
    const missing = additional.filter(
      (id) => !draft.records.has(id) && !draft.unreadableRecords.has(id)
    )
    additional.forEach((id) => recordIds.push(id))
    loadTargetedAgentSessionRecordRows(db, draft, missing)
  }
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
  const writes = buildAcknowledgedStoreRows(acknowledgement)
  if (recordsStale) {
    const refreshed = refreshRecordCorruptionSnapshot(db)
    writes.records.invalidRecordKeys = refreshed.hasInvalidRecordKeys
    writes.records.replaceUnreadable = [...refreshed.unreadableRecords]
  } else {
    advanceCleanRecordSnapshotStamp(db, priorRecords)
  }
  advanceCleanOperationSnapshotStamp(db, priorOps)
  return {
    kind: 'store',
    disposition: resolved.changed ? 'applied' : 'noop',
    writes,
    value: resolved.value
  }
}
