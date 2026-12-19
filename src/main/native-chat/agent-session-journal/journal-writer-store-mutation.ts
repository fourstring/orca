import { agentSessionRefusalError } from '../../../shared/agent-session/failures/agent-session-wire-refusals'
import { isAgentSessionId } from '../../../shared/agent-session/lifecycle/agent-session-record'
import { isAgentSessionSurfaceTabId } from '../../../shared/agent-session/view/agent-session-surface-tab-id'
import { journalForkAttachmentHeld, journalForkStageHeld } from './journal-fork-stage-state'
import { journalChatBusy } from './journal-forgotten-chats'
import { clearSuccessor } from '../../runtime/agent-session/records/agent-session-sender-identity-revision'
import {
  loadJournalWriterOperations,
  pruneJournalWriterOperations
} from './journal-writer-operation-expiry'
import { copyAgentSessionStoreCache } from '../../runtime/agent-session/records/agent-session-store-cache'
import { journalDomainPublicCursor } from './journal-domain-context-replacement'
import type Database from '../../sqlite/sync-database'
import { assertNoProtectedSessionTabsClaimed } from '../../runtime/agent-session/records/agent-session-record-founding'
import {
  markStoreStateSessionTabsUnreadable,
  protectedSessionIds
} from '../../runtime/agent-session/records/agent-session-records-changed'
import {
  agentSessionTabIndexMayHold,
  areBothBackgroundListsUnreadable,
  loadAgentSessionStoreTabsWithStatus,
  validateAgentSessionStoreTabsWrite
} from '../../runtime/agent-session/records/agent-session-tab-index-holds'
import {
  applyAgentSessionStoreMutation,
  agentSessionStoreMutationKeys,
  type AgentSessionStoreMutation
} from '../../runtime/agent-session/records/agent-session-store-mutation'
import {
  agentSessionStoreRowChanges,
  authoritativeSessionTabsAck,
  emptyJournalWriterStoreRows
} from './journal-writer-store-row-changes'
import type { AgentSessionStoreState } from '../../runtime/agent-session/records/agent-session-store-state'
import { JournalSqlScope } from './journal-sql-scope'
import { JournalSqlStatusContext } from './journal-sql-status-context'
import { readJournalSqlUsageLimitStopWithdrawal } from './journal-sql-signed-out-continue'
import {
  attributeAgentSessionRuntimeRecord,
  type AgentSessionRuntimeFacts
} from '../../runtime/agent-session/records/agent-session-runtime-attribution'

export { emptyJournalWriterStoreRows }

export type TargetedRecordRowLoader = (
  db: Database.Database,
  state: AgentSessionStoreState,
  recordIds: readonly string[],
  identity?: { adoptedNativeId?: string; missingPermission?: boolean }
) => void

export type SingleSessionClearConflictCheck = (
  db: Database.Database,
  state: AgentSessionStoreState,
  sessionIds: readonly string[]
) => boolean

/** No row draft survives this source group; SQLite owns composition and rollback. */
export function resolveJournalWriterStoreMutation(
  db: Database.Database,
  mutation: AgentSessionStoreMutation,
  at: number | undefined,
  planMode: 'default' | 'plan' | undefined,
  runtime: AgentSessionRuntimeFacts | undefined,
  loadTargetedRows: TargetedRecordRowLoader,
  hasClearConflict: SingleSessionClearConflictCheck
) {
  if (
    mutation.kind === 'command' &&
    mutation.command.kind === 'found' &&
    journalForkStageHeld(db, mutation.command.request.sessionId)
  ) {
    throw new Error('fork stage owns this child founding')
  }
  if (
    mutation.kind === 'command' &&
    ((mutation.command.kind === 'tab-visibility' &&
      mutation.command.tabId !== undefined &&
      !isAgentSessionSurfaceTabId(mutation.command.tabId)) ||
      (mutation.command.kind === 'tabs-show' &&
        !mutation.command.sessionIds.every((sessionId) => isAgentSessionId(sessionId))))
  ) {
    throw agentSessionRefusalError('agent_session_operation_invalid', {
      reason: 'requestMalformed'
    })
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
  let tabsLoad: ReturnType<typeof loadAgentSessionStoreTabsWithStatus> | undefined
  // Main's word that a forgotten chat holds no tab is checked here; any doubt loads the index.
  if (
    identity.tabs ||
    (mutation.kind === 'command' &&
      mutation.command.kind === 'forget-idle' &&
      agentSessionTabIndexMayHold(db, mutation.command.sessionId))
  ) {
    tabsLoad = loadAgentSessionStoreTabsWithStatus(db)
    state.sessionTabs = tabsLoad.sessionTabs
    if (
      tabsLoad.hasUnreadableEntries ||
      tabsLoad.protectedTabIds.size > 0 ||
      tabsLoad.protectedSessionIds.size > 0
    ) {
      markStoreStateSessionTabsUnreadable(
        state,
        tabsLoad.protectedTabIds,
        tabsLoad.protectedSessionIds
      )
    }
  }
  if (
    mutation.kind === 'command' &&
    mutation.command.kind === 'tab-visibility' &&
    !mutation.command.visible &&
    state.sessionTabs === null &&
    protectedSessionIds(state).has(mutation.command.sessionId)
  ) {
    throw agentSessionRefusalError('agent_session_journal_unreadable', { reason: 'journalCorrupt' })
  }
  const recordIds = [
    ...identity.recordIds,
    ...(state.sessionTabs === null ? (identity.legacyRecordIds ?? []) : [])
  ]
  loadTargetedRows(db, state, recordIds, identity)
  const loadRecord = (id: string) => loadTargetedRows(db, state, [id])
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
        (mutation.command.sessionIds.some(
          (sessionId) =>
            journalForkStageHeld(db, sessionId) || journalForkAttachmentHeld(db, sessionId)
        ) ||
          (mutation.command.singleSessionOnly === true &&
            hasClearConflict(db, state, mutation.command.sessionIds)))))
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
    let arrayReplacements: Map<unknown, unknown> | null = null
    for (const [id, after] of draft.records) {
      const attributed = attributeAgentSessionRuntimeRecord(
        state.records.get(id),
        after,
        runtime.ends,
        runtime.incarnation
      )
      if (attributed === after) {
        continue
      }
      draft.records.set(id, attributed)
      if (value instanceof Map && value.get(id) === after) {
        value.set(id, attributed)
      }
      if (Array.isArray(value)) {
        arrayReplacements ??= new Map()
        arrayReplacements.set(after, attributed)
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
    if (arrayReplacements && Array.isArray(value)) {
      value = value.map((entry) => arrayReplacements.get(entry) ?? entry)
    }
  }
  const changed = agentSessionStoreRowChanges(state, draft)
  const writes = changed ?? emptyJournalWriterStoreRows()
  if (state.sessionTabs === null && writes.sessionTabs !== null && tabsLoad) {
    const diskBg = tabsLoad.background.ids
    const hiddenId =
      mutation.kind === 'command' &&
      mutation.command.kind === 'tab-visibility' &&
      !mutation.command.visible &&
      !mutation.command.background
        ? mutation.command.sessionId
        : null
    const add = (writes.sessionTabs.background?.add ?? []).filter(
      (id) => draft.sessionTabs?.tabIdFor(id) === undefined
    )
    const remove = [
      ...new Set([
        ...(writes.sessionTabs.background?.remove ?? []),
        ...diskBg.filter((id) => draft.sessionTabs?.tabIdFor(id) !== undefined || id === hiddenId)
      ])
    ]
    writes.sessionTabs.background = add.length > 0 || remove.length > 0 ? { add, remove } : null
  }
  if (writes.sessionTabs !== null) {
    validateAgentSessionStoreTabsWrite(db, writes.sessionTabs)
  }
  if (
    mutation.kind === 'command' &&
    mutation.command.kind === 'tab-visibility' &&
    !mutation.command.visible &&
    state.sessionTabs?.tabIdFor(mutation.command.sessionId) === undefined &&
    areBothBackgroundListsUnreadable(db)
  ) {
    throw agentSessionRefusalError('agent_session_journal_unreadable', { reason: 'journalCorrupt' })
  }
  return {
    writes,
    acknowledgement: {
      writes,
      draft,
      touchedOperationsRemove: touched.operations.remove,
      recordIds: identity.recordIds,
      operationKeys,
      authoritativeSessionTabs: tabsLoad ? authoritativeSessionTabsAck(tabsLoad) : null
    },
    value,
    changed: changed !== null || touched.operations.remove.length > 0
  }
}
