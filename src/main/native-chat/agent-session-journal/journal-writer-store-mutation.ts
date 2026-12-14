import { journalForkAttachmentHeld, journalForkStageHeld } from './journal-fork-stage-state'
import { journalChatBusy } from './journal-forgotten-chats'
import { clearSuccessor } from '../../runtime/agent-session/records/agent-session-sender-identity-revision'
import {
  loadJournalWriterOperations,
  pruneJournalWriterOperations
} from './journal-writer-operation-expiry'
import { copyAgentSessionStoreCache } from '../../runtime/agent-session/records/agent-session-store-cache'
import { journalDomainPublicCursor } from './journal-domain-context-replacement'
import {
  AGENT_SESSION_RECORD_SELECT_COLUMNS,
  AMBIGUOUS_AGENT_SESSION_RECORD_SQL,
  loadSelectedAgentSessionRecordRow
} from '../../runtime/agent-session/records/agent-session-record-rows'
import type Database from '../../sqlite/sync-database'
import {
  assertNoProtectedSessionTabsClaimed,
  markStoreStateSessionTabsUnreadable
} from '../../runtime/agent-session/records/agent-session-records-changed'
import {
  agentSessionTabIndexMayHold,
  loadAgentSessionStoreTabsWithStatus
} from '../../runtime/agent-session/records/agent-session-tab-index-holds'
import { encodeAgentSessionRecord } from '../../../shared/agent-session/lifecycle/records/agent-session-record-stored-form'
import {
  applyAgentSessionStoreMutation,
  agentSessionStoreMutationKeys,
  type AgentSessionStoreMutation
} from '../../runtime/agent-session/records/agent-session-store-mutation'
import {
  agentSessionStoreRowChanges,
  type AgentSessionStoreRowWrites
} from './journal-writer-store-row-changes'
import type { AgentSessionStoreState } from '../../runtime/agent-session/records/agent-session-store-state'
import { JournalSqlScope } from './journal-sql-scope'
import { JournalSqlStatusContext } from './journal-sql-status-context'
import { readJournalSqlUsageLimitStopWithdrawal } from './journal-sql-status-cuts'
import {
  attributeAgentSessionRuntimeRecord,
  type AgentSessionRuntimeFacts
} from '../../runtime/agent-session/records/agent-session-runtime-attribution'

export function emptyJournalWriterStoreRows(): AgentSessionStoreRowWrites {
  return {
    records: { upsert: [], remove: [] },
    operations: { upsert: [], remove: [] },
    retiredClaimKeys: null,
    sessionTabs: null
  }
}

/** No row draft survives this source group; SQLite owns composition and rollback. */
export function resolveJournalWriterStoreMutation(
  db: Database.Database,
  mutation: AgentSessionStoreMutation,
  at: number | undefined,
  planMode?: 'default' | 'plan',
  runtime?: AgentSessionRuntimeFacts
): {
  writes: AgentSessionStoreRowWrites
  acknowledged: AgentSessionStoreRowWrites
  value: unknown
  changed: boolean
} {
  if (
    mutation.kind === 'command' &&
    mutation.command.kind === 'found' &&
    journalForkStageHeld(db, mutation.command.request.sessionId)
  ) {
    throw new Error('fork stage owns this child founding')
  }
  const state: AgentSessionStoreState = {
    records: new Map(),
    operations: new Map(),
    unreadableRecords: new Map(),
    retiredClaimKeys: [],
    sessionTabs: null
  }
  const touched = emptyJournalWriterStoreRows()
  const identity = agentSessionStoreMutationKeys(mutation)
  // Main's word that a forgotten chat holds no tab is checked here; any doubt loads the index.
  if (
    identity.tabs ||
    (mutation.kind === 'command' &&
      mutation.command.kind === 'forget-idle' &&
      agentSessionTabIndexMayHold(db, mutation.command.sessionId))
  ) {
    const tabsLoad = loadAgentSessionStoreTabsWithStatus(db)
    state.sessionTabs = tabsLoad.sessionTabs
    if (tabsLoad.hasUnreadableEntries || tabsLoad.protectedTabIds.size > 0) {
      markStoreStateSessionTabsUnreadable(state, tabsLoad.protectedTabIds)
    }
  }
  const recordIds = [
    ...identity.recordIds,
    ...(state.sessionTabs === null ? (identity.legacyRecordIds ?? []) : [])
  ]
  const extraPredicates: string[] = []
  if (identity.adoptedNativeId !== undefined) {
    extraPredicates.push('adopted_native_id = ?')
  }
  if (identity.missingPermission) {
    extraPredicates.push(`CASE WHEN NOT (${AMBIGUOUS_AGENT_SESSION_RECORD_SQL})
      THEN json_type(record_json,'$.permissionMode') IS NULL ELSE 0 END`)
  }
  if (extraPredicates.length > 0) {
    extraPredicates.push("typeof(session_id) != 'text'")
  }
  const recordIdsJson = JSON.stringify(recordIds)
  for (const row of db
    .prepare(`SELECT ${AGENT_SESSION_RECORD_SELECT_COLUMNS} FROM agent_session_records
      WHERE session_id IN (SELECT value FROM json_each(?))
        OR CAST(session_id AS BLOB) IN (SELECT CAST(value AS BLOB) FROM json_each(?))
        ${extraPredicates.map((predicate) => `OR (${predicate})`).join(' ')} ORDER BY rowid`)
    .all(
      recordIdsJson,
      recordIdsJson,
      ...(identity.adoptedNativeId !== undefined ? [identity.adoptedNativeId] : [])
    )) {
    loadSelectedAgentSessionRecordRow(state, row, false)
  }
  const loadRecord = (id: string) => {
    for (const row of db
      .prepare(
        `SELECT ${AGENT_SESSION_RECORD_SELECT_COLUMNS} FROM agent_session_records
         WHERE session_id = ? OR CAST(session_id AS BLOB) = CAST(? AS BLOB) ORDER BY rowid`
      )
      .all(id, id)) {
      loadSelectedAgentSessionRecordRow(state, row, false)
    }
  }
  if (mutation.kind === 'command' && mutation.command.kind === 'forget-idle') {
    // Read only: a surviving /clear continuation keeps the chat it came from.
    const successor = clearSuccessor(state.records.get(mutation.command.sessionId))
    if (successor !== null) {
      loadRecord(successor)
    }
  }
  if (mutation.kind === 'command' && mutation.command.kind === 'forget-chat') {
    for (const sessionId of mutation.command.sessionIds) {
      const successor = clearSuccessor(state.records.get(sessionId))
      if (successor !== null && !mutation.command.sessionIds.includes(successor)) {
        loadRecord(successor)
      }
    }
  }
  if (identity.pruneAt !== undefined) {
    touched.operations.remove.push(...pruneJournalWriterOperations(db, identity.pruneAt))
  }
  const { operationKeys, operations } = loadJournalWriterOperations(db, identity)
  for (const [key, saved] of operations) {
    state.operations.set(key, saved)
    if (
      mutation.kind === 'command' &&
      (mutation.command.kind === 'reserve' || mutation.command.kind === 'found') &&
      saved.outcome.status === 'succeeded' &&
      !identity.recordIds.includes(saved.outcome.sessionId)
    ) {
      identity.recordIds.push(saved.outcome.sessionId)
      loadRecord(saved.outcome.sessionId)
    }
  }
  const draft = copyAgentSessionStoreCache(state)
  const action = mutation.kind === 'operation' ? mutation.record : undefined
  const head =
    mutation.kind === 'rewind-complete' ||
    (action?.action.kind === 'stop-continue' && action.action.enabled)
      ? db
          .prepare(
            'SELECT epoch,last_sequence FROM journal_chat_state WHERE session_id=? AND epoch IS NOT NULL'
          )
          .get(mutation.kind === 'rewind-complete' ? mutation.sessionId : (action?.sessionId ?? ''))
      : undefined
  const continueCut =
    head && (action || mutation.kind === 'rewind-complete')
      ? readJournalSqlUsageLimitStopWithdrawal(
          new JournalSqlStatusContext(
            new JournalSqlScope(
              db,
              mutation.kind === 'rewind-complete' ? mutation.sessionId : (action?.sessionId ?? ''),
              String(head.epoch)
            )
          )
        )
      : undefined
  const sleepingWithPendingInput =
    mutation.kind === 'record' &&
    mutation.command.kind === 'sleep' &&
    !!db
      .prepare(`SELECT 1 FROM journal_submission_attempts AS input
    JOIN journal_chat_state AS chat ON chat.session_id=input.session_id AND chat.epoch=input.epoch
    WHERE input.session_id=? AND input.current=1 AND input.dispatch_state='pending' LIMIT 1`)
      .get(mutation.sessionId)
  const forgetRefused =
    mutation.kind === 'command' &&
    ((mutation.command.kind === 'forget-idle' &&
      journalChatBusy(db, mutation.command.sessionId, mutation.command.idleBefore)) ||
      (mutation.command.kind === 'forget-chat' &&
        // Only a fork reading it holds a stopped chat; its queued text goes with it.
        mutation.command.sessionIds.some(
          (sessionId) =>
            journalForkStageHeld(db, sessionId) || journalForkAttachmentHeld(db, sessionId)
        )))
  let value = sleepingWithPendingInput
    ? null
    : forgetRefused
      ? false
      : applyAgentSessionStoreMutation(draft, mutation, at, {
          planMode,
          continueCut,
          cursor:
            mutation.kind === 'rewind-complete' && head
              ? journalDomainPublicCursor(
                  db,
                  { sessionId: mutation.sessionId, epoch: String(head.epoch) },
                  Number(head.last_sequence)
                )
              : undefined
        })
  assertNoProtectedSessionTabsClaimed(state, draft.sessionTabs)
  if (runtime) {
    for (const [id, after] of draft.records) {
      const before = state.records.get(id)
      const attributed = attributeAgentSessionRuntimeRecord(
        before,
        after,
        runtime.ends,
        runtime.incarnation
      )
      draft.records.set(id, attributed)
      if (value instanceof Map && value.get(id) === after) {
        value.set(id, attributed)
      }
      if (Array.isArray(value)) {
        value = value.map((entry) => (entry === after ? attributed : entry))
      }
      if (value === after) {
        value = attributed
      } else if (
        value &&
        typeof value === 'object' &&
        'record' in value &&
        value.record === after
      ) {
        value = { ...value, record: attributed }
      }
    }
  }
  const changed = agentSessionStoreRowChanges(state, draft)
  const writes = changed ?? emptyJournalWriterStoreRows()
  const acknowledged = {
    ...writes,
    records: { upsert: [...writes.records.upsert], remove: [...writes.records.remove] },
    operations: {
      upsert: [...writes.operations.upsert],
      remove: [...writes.operations.remove, ...touched.operations.remove].filter(
        (key) => !writes.operations.upsert.some(([id]) => id === key)
      )
    }
  }
  for (const id of identity.recordIds) {
    if (acknowledged.records.upsert.some(([key]) => key === id)) {
      continue
    }
    const record = draft.records.get(id)
    if (record) {
      acknowledged.records.upsert.push([id, JSON.stringify(encodeAgentSessionRecord(record))])
    } else if (!draft.unreadableRecords.has(id)) {
      acknowledged.records.remove.push(id)
    }
  }
  for (const key of operationKeys) {
    if (acknowledged.operations.upsert.some(([id]) => id === key)) {
      continue
    }
    const row = draft.operations.get(key)
    if (row) {
      acknowledged.operations.upsert.push([key, JSON.stringify(row)])
    } else {
      acknowledged.operations.remove.push(key)
    }
  }
  return {
    writes,
    acknowledged,
    value,
    changed: changed !== null || touched.operations.remove.length > 0
  }
}
