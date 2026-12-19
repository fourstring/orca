import { isDeepStrictEqual } from 'node:util'
import { writeDeletedChat } from './journal-deleted-chats'
import Database from '../../sqlite/sync-database'
import { sqliteSchemaAccess } from '../../sqlite/sqlite-schema-write-floor'
import { readInlineChatFileIdentity } from '../../inline-chat/db-worker/inline-chat-db-worker-store-registry'
import * as inlineSchema from '../../inline-chat/inline-chat-database-schema'
import { selectThreadBySessionId } from '../../inline-chat/inline-chat-database-queries'
import * as forget from '../../runtime/agent-session/records/agent-session-record-forget'
import * as batch from './journal-sql-batch'
import type { SqliteRow } from '../../sqlite/sqlite-statement'
import * as snapshots from '../../runtime/agent-session/records/agent-session-background-meta'
import * as recordRows from '../../runtime/agent-session/records/agent-session-record-rows'
import { collectUnreadableLineage } from '../../runtime/agent-session/records/agent-session-record-lineage'
import { clearSuccessor } from '../../runtime/agent-session/records/agent-session-sender-identity-revision'
import type { AgentSessionStoreState } from '../../runtime/agent-session/records/agent-session-store-state'
import * as tabHolds from '../../runtime/agent-session/records/agent-session-tab-index-holds'
import * as rowChanges from './journal-writer-store-row-changes'
import type * as effects from './journal-writer-effects'
import type { JournalRow } from './durable-rows/journal-row-schema'
import { advanceCleanOperationSnapshotStamp } from './journal-writer-operation-expiry'
import { resolveJournalWriterStoreMutation } from './journal-writer-store-mutation'
import { commitAgentSessionPublicationFence } from '../../runtime/agent-session/agent-session-publication-fence'
import { markJournalChatForgotten } from './journal-forgotten-chats'
import { absorbForgottenJournalLegacyChat } from './database/journal-legacy-compare'
import { forgetJournalConnectorReplies } from './connector-replies/journal-connector-replies'

const rowidBigInt = (row: SqliteRow) => BigInt(String(row.rowid ?? '0'))

function loadTargetedAgentSessionRecordRows(
  db: Database.Database,
  state: AgentSessionStoreState,
  recordIds: readonly string[],
  identity: { adoptedNativeId?: string; missingPermission?: boolean } = {}
): void {
  const snapshot =
    identity.missingPermission || identity.adoptedNativeId !== undefined
      ? recordRows.ensureDecodedRecordCorruptionSnapshot(db)
      : undefined
  if (identity.missingPermission && snapshot) {
    snapshot.decodedRecords.forEach(
      (record, id) => record.permissionMode === undefined && state.records.set(id, record)
    )
  }
  const select = `SELECT ${recordRows.AGENT_SESSION_RECORD_SELECT_COLUMNS} FROM agent_session_records WHERE`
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
    addRows(
      db.prepare(`${select} adopted_native_id = ? ORDER BY rowid`).all(identity.adoptedNativeId)
    )
  }
  const ordered = [...collected.values()].sort((l, r) => {
    const a = rowidBigInt(l)
    const b = rowidBigInt(r)
    return a < b ? -1 : a > b ? 1 : 0
  })
  const collectLineage = collectUnreadableLineage()
  for (const row of ordered) {
    const id = recordRows.loadSelectedAgentSessionRecordRow(state, row, false)
    collectLineage(state, id, snapshots.inspectConservativeRowClearSuccessors(db, row))
  }
  if (snapshot?.hasNonTextSessionIds) {
    snapshot.decodedUnreadable.forEach((entry, id) => {
      state.records.delete(id)
      state.unreadableRecords.set(id, entry)
    })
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
  const snapshot = recordRows.ensureDecodedRecordCorruptionSnapshot(db)
  return snapshot.hasUnparseableRecords || snapshot.hiddenClearSuccessors.has(targetId)
}

function reserveInlineChatDeletion(
  domain: Database.Database,
  guard: forget.AgentSessionInlineChatCommitGuard,
  chatForget: forget.AgentSessionChatForget
): boolean {
  const { admissionFence: fence, dbPath, expectedFileIdentity, targetSessionId } = guard
  if (
    !forget.matchesInlineChatTarget(guard, chatForget) ||
    typeof dbPath !== 'string' ||
    !dbPath.trim() ||
    dbPath.includes('\0') ||
    dbPath.startsWith(':memory:') ||
    (fence && Atomics.load(fence, 0) !== forget.DeleteAdmission.open)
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
        const version = inlineSchema.INLINE_CHAT_MIGRATIONS.length
        const floorSql = "SELECT 1 FROM schema_meta WHERE key='write_floor' AND value > ?"
        if (
          sqliteSchemaAccess(inlineDb, version) !== 'current' ||
          inlineDb.prepare(floorSql).get(version) ||
          inlineSchema.readDbCreatedAt(inlineDb) !== guard.expectedDbCreatedAt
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
    ack.authoritativeSessionTabs = rowChanges.authoritativeSessionTabsAck(
      tabHolds.loadAgentSessionStoreTabsWithStatus(db)
    )
  }
  const { authoritativeSessionTabs: tabs, draft, recordIds } = ack
  const ids = new Set(recordIds)
  const targeted = ids.size
  tabs?.tabs.forEach(({ sessionId }) => ids.add(sessionId))
  tabs?.background?.add.forEach((id) => ids.add(id))
  if (!reconcile) {
    const missing = [...ids]
      .slice(targeted)
      .filter((id) => !draft.records.has(id) && !draft.unreadableRecords.has(id))
    if (missing.length) {
      loadTargetedAgentSessionRecordRows(db, draft, missing)
    }
    return rowChanges.buildAcknowledgedStoreRows({ ...ack, recordIds: [...ids] })
  }
  const snapshot = recordRows.ensureDecodedRecordCorruptionSnapshot(db)
  draft.records = snapshot.decodedRecords
  draft.unreadableRecords = snapshot.decodedUnreadable
  const previous = snapshots.readPublishedRecordReconciliation(db)
  draft.records.forEach(
    (rec, id) => (!previous || !isDeepStrictEqual(previous.records.get(id), rec)) && ids.add(id)
  )
  previous?.records.forEach((_, id) => !draft.records.has(id) && ids.add(id))
  previous?.unreadableIds.forEach((id) => !draft.unreadableRecords.has(id) && ids.add(id))
  const writes = rowChanges.buildAcknowledgedStoreRows({ ...ack, recordIds: [...ids] })
  if (!previous) {
    writes.records.authoritativeRecords = true
  }
  writes.records.invalidRecordKeys = snapshot.hasInvalidRecordKeys
  writes.records.replaceUnreadable = writes.records.unreadableUpsert ?? []
  delete writes.records.unreadableUpsert
  snapshots.markPublishedRecordReconciliation(db, draft.records, draft.unreadableRecords.keys())
  return writes
}

function rekeyJournalChatState(db: Database.Database, appliedList: readonly unknown[]): void {
  const rekey = db.prepare(
    'UPDATE journal_chat_state SET workspace_id = ? WHERE session_id = ? AND workspace_id = ?'
  )
  for (const entry of appliedList) {
    if (
      entry &&
      typeof entry === 'object' &&
      'sessionId' in entry &&
      'fromWorkspaceId' in entry &&
      'toWorkspaceId' in entry &&
      typeof entry.sessionId === 'string' &&
      typeof entry.fromWorkspaceId === 'string' &&
      typeof entry.toWorkspaceId === 'string'
    ) {
      rekey.run(entry.toWorkspaceId, entry.sessionId, entry.fromWorkspaceId)
    }
  }
}

export function applyJournalWriterStoreEffect(
  db: Database.Database,
  effect: Extract<effects.JournalWriterEffect, { kind: 'store' }>,
  rows: readonly (JournalRow | effects.JournalWriterCoordinate)[] = []
): effects.JournalWriterStoreResult {
  const { readSqliteTableSnapshotStamp } = snapshots
  const priorTabs = readSqliteTableSnapshotStamp(db, 'tabs')
  const priorRecords = readSqliteTableSnapshotStamp(db, 'records')
  const priorOps = readSqliteTableSnapshotStamp(db, 'operations')
  const needsReconcile = snapshots.needsPublishedRecordReconciliation(db, priorRecords)
  const input = effect.mutation.input
  const command = input.kind === 'command' ? input.command : null
  const planMode = rows
    .flatMap((row) =>
      'planApprovalMode' in row && row.planApprovalMode ? [row.planApprovalMode] : []
    )
    .at(-1)
  const resolved = resolveJournalWriterStoreMutation(
    db,
    input,
    effect.mutation.at,
    planMode,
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
    acknowledgement.writes = rowChanges.emptyJournalWriterStoreRows()
    const writes = needsReconcile ? acknowledge(db, acknowledgement, true) : acknowledgement.writes
    return { kind: 'store', disposition: 'noop', writes, value: false }
  }
  if (
    command?.kind === 'tab-visibility' &&
    !batch.registerJournalBatchPublicationFence(db, command.writerFence)
  ) {
    commitAgentSessionPublicationFence(command.writerFence)
  }
  recordRows.writeAgentSessionStoreRows(db, resolved.writes)
  const tabStampBase =
    resolved.writes.sessionTabs === null ? priorTabs : readSqliteTableSnapshotStamp(db, 'tabs')
  if (command?.kind === 'rekey-workspace-locations' && Array.isArray(value) && value.length > 0) {
    rekeyJournalChatState(db, value)
  }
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
  tabHolds.advanceNonTabSnapshotTotalChanges(db, tabStampBase)
  snapshots.advanceCleanRecordSnapshotStamp(db, priorRecords, acknowledgement)
  if (!needsReconcile) {
    snapshots.advancePublishedRecordReconciliation(db, priorRecords, acknowledgement)
  }
  advanceCleanOperationSnapshotStamp(db, priorOps)
  const writes = acknowledge(db, acknowledgement, needsReconcile)
  const disposition = resolved.changed ? 'applied' : 'noop'
  return { kind: 'store', disposition, writes, value }
}
