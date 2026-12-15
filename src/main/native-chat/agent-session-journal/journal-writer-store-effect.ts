import { isDeepStrictEqual } from 'node:util'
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
import * as batch from './journal-sql-batch'
import type { SqliteRow } from '../../sqlite/sqlite-statement'
import * as snapshots from '../../runtime/agent-session/records/agent-session-background-meta'
import {
  AGENT_SESSION_RECORD_SELECT_COLUMNS,
  ensureDecodedRecordCorruptionSnapshot,
  loadSelectedAgentSessionRecordRow,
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

function loadTargetedAgentSessionRecordRows(
  db: Database.Database,
  state: AgentSessionStoreState,
  recordIds: readonly string[],
  identity: { adoptedNativeId?: string; missingPermission?: boolean } = {}
): void {
  const snapshot =
    identity.missingPermission || identity.adoptedNativeId !== undefined
      ? ensureDecodedRecordCorruptionSnapshot(db)
      : undefined
  if (identity.missingPermission && snapshot) {
    for (const [id, record] of snapshot.decodedRecords) {
      if (record.permissionMode === undefined) {
        state.records.set(id, record)
      }
    }
  }
  const select = `SELECT ${AGENT_SESSION_RECORD_SELECT_COLUMNS} FROM agent_session_records WHERE`
  const collected = new Map<string, SqliteRow>()
  const addRows = (rows: readonly SqliteRow[]) =>
    rows.forEach((row) => collected.set(String(row.rowid), row))
  const uniqueIds = [...new Set(recordIds)]
  for (let start = 0; start < uniqueIds.length; start += 200) {
    const params = uniqueIds
      .slice(start, start + 200)
      .flatMap((id) => [id, Buffer.from(id, 'utf8')])
    const sql = `${select} session_id IN (${params.map(() => '?').join(',')}) ORDER BY rowid`
    addRows(db.prepare(sql).all(...params))
  }
  if (identity.adoptedNativeId !== undefined) {
    const sql = `${select} adopted_native_id = ? ORDER BY rowid`
    addRows(db.prepare(sql).all(identity.adoptedNativeId))
  }
  const ordered = [...collected.values()].sort((left, right) => {
    const a = BigInt(String(left.rowid ?? '0'))
    const b = BigInt(String(right.rowid ?? '0'))
    return a < b ? -1 : a > b ? 1 : 0
  })
  const collectLineage = collectUnreadableLineage()
  for (const row of ordered) {
    const id = loadSelectedAgentSessionRecordRow(state, row, false)
    collectLineage(state, id, snapshots.inspectConservativeRowClearSuccessors(db, row))
  }
  if (snapshot?.hasNonTextSessionIds) {
    for (const [id, entry] of snapshot.decodedUnreadable) {
      state.records.delete(id)
      state.unreadableRecords.set(id, entry)
    }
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
  const snapshot = ensureDecodedRecordCorruptionSnapshot(db)
  return snapshot.hasUnparseableRecords || snapshot.hiddenClearSuccessors.has(targetId)
}

function reserveInlineChatDeletion(
  domain: Database.Database,
  guard: AgentSessionInlineChatCommitGuard,
  forget: AgentSessionChatForget
): boolean {
  const { admissionFence: fence, dbPath, expectedFileIdentity, targetSessionId } = guard
  if (
    !matchesInlineChatTarget(guard, forget) ||
    typeof dbPath !== 'string' ||
    !dbPath.trim() ||
    dbPath.includes('\0') ||
    dbPath.startsWith(':memory:') ||
    (fence && Atomics.load(fence, 0) !== DeleteAdmission.open)
  ) {
    return false
  }
  try {
    return batch.reserveJournalBatchDatabase(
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
        return matches && (!fence || batch.registerJournalBatchAdmissionFence(domain, fence))
      }
    )
  } catch (error) {
    if (error instanceof batch.SplitBatch) {
      throw error
    }
    return false
  }
}

type Acknowledgement = ReturnType<typeof resolveJournalWriterStoreMutation>['acknowledgement']

function acknowledge(db: Database, ack: Acknowledgement, reconcile: boolean) {
  if (ack.writes.sessionTabs !== null || (reconcile && !ack.authoritativeSessionTabs)) {
    ack.authoritativeSessionTabs = authoritativeSessionTabsAck(
      loadAgentSessionStoreTabsWithStatus(db)
    )
  }
  const { authoritativeSessionTabs: tabs, draft, recordIds } = ack
  const ids = new Set(recordIds)
  const targeted = ids.size
  tabs?.tabs.forEach(({ sessionId }) => ids.add(sessionId))
  tabs?.background?.forEach((id) => ids.add(id))
  if (!reconcile) {
    const missing = [...ids]
      .slice(targeted)
      .filter((id) => !draft.records.has(id) && !draft.unreadableRecords.has(id))
    if (missing.length) {
      loadTargetedAgentSessionRecordRows(db, draft, missing)
    }
    return buildAcknowledgedStoreRows({ ...ack, recordIds: [...ids] })
  }
  const snapshot = ensureDecodedRecordCorruptionSnapshot(db)
  draft.records = snapshot.decodedRecords
  draft.unreadableRecords = snapshot.decodedUnreadable
  const previous = snapshots.readPublishedRecordReconciliation(db)
  for (const [id, record] of draft.records) {
    if (!previous || !isDeepStrictEqual(previous.records.get(id), record)) {
      ids.add(id)
    }
  }
  for (const id of previous?.records.keys() ?? []) {
    if (!draft.records.has(id)) {
      ids.add(id)
    }
  }
  for (const id of previous?.unreadableIds ?? []) {
    if (!draft.unreadableRecords.has(id)) {
      ids.add(id)
    }
  }
  const writes = buildAcknowledgedStoreRows({ ...ack, recordIds: [...ids] })
  if (!previous) {
    writes.records.authoritativeRecords = true
  }
  writes.records.invalidRecordKeys = snapshot.hasInvalidRecordKeys
  writes.records.replaceUnreadable = writes.records.unreadableUpsert ?? []
  delete writes.records.unreadableUpsert
  snapshots.markPublishedRecordReconciliation(db, draft.records, draft.unreadableRecords.keys())
  return writes
}

export function applyJournalWriterStoreEffect(
  db: Database.Database,
  effect: Extract<JournalWriterEffect, { kind: 'store' }>,
  rows: readonly (JournalRow | JournalWriterCoordinate)[] = []
): JournalWriterStoreResult {
  const { readSqliteTableSnapshotStamp } = snapshots
  const priorTabs = readSqliteTableSnapshotStamp(db, 'tabs')
  const priorRecords = readSqliteTableSnapshotStamp(db, 'records')
  const priorOps = readSqliteTableSnapshotStamp(db, 'operations')
  const needsReconcile = snapshots.needsPublishedRecordReconciliation(db, priorRecords)
  const input = effect.mutation.input
  const command = input.kind === 'command' ? input.command : null
  const resolved = resolveJournalWriterStoreMutation(
    db,
    input,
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
  const { acknowledgement, value } = resolved
  if (
    command?.kind === 'forget-chat' &&
    command.inlineChatGuard &&
    value === true &&
    !reserveInlineChatDeletion(db, command.inlineChatGuard, command)
  ) {
    acknowledgement.writes = emptyJournalWriterStoreRows()
    const writes = needsReconcile ? acknowledge(db, acknowledgement, true) : acknowledgement.writes
    return { kind: 'store', disposition: 'noop', writes, value: false }
  }
  if (
    command?.kind === 'tab-visibility' &&
    !batch.registerJournalBatchPublicationFence(db, command.writerFence)
  ) {
    commitAgentSessionPublicationFence(command.writerFence)
  }
  writeAgentSessionStoreRows(db, resolved.writes)
  const tabStampBase =
    resolved.writes.sessionTabs === null ? priorTabs : readSqliteTableSnapshotStamp(db, 'tabs')
  if (value === true && (command?.kind === 'forget-chat' || command?.kind === 'forget-idle')) {
    const forgotten = command.kind === 'forget-chat' ? command.sessionIds : [command.sessionId]
    for (const sessionId of forgotten) {
      markJournalChatForgotten(db, sessionId)
      absorbForgottenJournalLegacyChat(db, sessionId)
      // Its connector requests are owed an outcome still: the chat no longer has them.
      forgetJournalConnectorReplies(db, sessionId, Date.now())
    }
    if (command.kind === 'forget-chat') {
      // In the deletion's own transaction: nothing can see the records gone without the tombstone.
      const { chatId, sessionIds, conversations } = command
      writeDeletedChat(db, {
        chatId,
        sessionIds: [...sessionIds],
        conversations: [...conversations]
      })
    }
  }
  advanceNonTabSnapshotTotalChanges(db, tabStampBase)
  snapshots.advanceCleanRecordSnapshotStamp(db, priorRecords, acknowledgement)
  if (!needsReconcile) {
    snapshots.advancePublishedRecordReconciliation(db, priorRecords, acknowledgement)
  }
  advanceCleanOperationSnapshotStamp(db, priorOps)
  const writes = acknowledge(db, acknowledgement, needsReconcile)
  const disposition = resolved.changed ? 'applied' : 'noop'
  return { kind: 'store', disposition, writes, value }
}
