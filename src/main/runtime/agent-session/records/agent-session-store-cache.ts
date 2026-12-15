import { decodePersistedAgentSessionRecord } from '../../../../shared/agent-session/lifecycle/records/agent-session-record-stored-form'
import { isDeepStrictEqual } from 'node:util'
import { sessionCrewChanges } from '../../orchestration/crew/crew-changes'
import { agentSessionTabTableFromStored } from './agent-session-tab-table'
import {
  agentSessionStoreRowChanges,
  readSessionTabProtectionSnapshot,
  type AgentSessionStoreRowWrites
} from '../../../native-chat/agent-session-journal/journal-writer-store-row-changes'
import type { AgentSessionStoreState } from './agent-session-store-state'
import { changesAgentSenderIdentity } from './agent-session-sender-identity-revision'
import { markStoreStateUnparseableClearPredecessors } from './agent-session-record-lineage'
import {
  preserveInvalidRecordKeysState,
  preserveUnreadableSessionTabsState,
  replaceSessionTabProtectionState,
  setInvalidRecordKeysState
} from './agent-session-records-changed'
import {
  isReadableAgentSessionStoreOperation,
  isReadableAgentSessionStoreRecord
} from './agent-session-store-row-rules'

function applyUnreadableRows(
  state: AgentSessionStoreState,
  records: AgentSessionStoreRowWrites['records']
): void {
  if (records.invalidRecordKeys !== undefined) {
    setInvalidRecordKeysState(state, records.invalidRecordKeys)
  }
  let next = records.replaceUnreadable && new Map(records.replaceUnreadable)
  next?.forEach((_entry, id) => state.records.delete(id))
  for (const id of [
    ...records.remove,
    ...(records.unreadableRemove ?? []),
    ...records.upsert.map(([key]) => key)
  ]) {
    if ((next ?? state.unreadableRecords).has(id)) {
      next ??= new Map(state.unreadableRecords)
      next.delete(id)
    }
  }
  for (const [id, entry] of records.unreadableUpsert ?? []) {
    next ??= new Map(state.unreadableRecords)
    state.records.delete(id)
    next.set(id, entry)
  }
  if (next) {
    state.unreadableRecords = next
    markStoreStateUnparseableClearPredecessors(state)
  }
}

/** Acknowledgements preserve the writer's installed lease and explicit recovery verdicts. */
export function applyAgentSessionStoreCacheRows(
  draft: AgentSessionStoreState,
  writes: AgentSessionStoreRowWrites
): void {
  if (writes.records.authoritativeRecords) {
    draft.records.clear()
  }
  for (const [id, json] of writes.records.upsert) {
    const saved: unknown = JSON.parse(json)
    if (!isReadableAgentSessionStoreRecord(id, saved)) {
      throw new Error('the writer returned an unreadable record')
    }
    draft.records.set(id, decodePersistedAgentSessionRecord(saved).record)
  }
  for (const id of writes.records.remove) {
    draft.records.delete(id)
  }
  applyUnreadableRows(draft, writes.records)
  for (const [key, json] of writes.operations.upsert) {
    const saved: unknown = JSON.parse(json)
    if (!isReadableAgentSessionStoreOperation(key, saved)) {
      throw new Error('the writer returned an unreadable operation')
    }
    draft.operations.set(key, saved)
  }
  for (const key of writes.operations.remove) {
    draft.operations.delete(key)
  }
  if (writes.retiredClaimKeys !== null) {
    draft.retiredClaimKeys = writes.retiredClaimKeys
  }
  if (writes.sessionTabs !== null) {
    const prior = draft.sessionTabs
    const { authoritativeBackground, background, backgroundBackfilled } = writes.sessionTabs
    const fallback = authoritativeBackground ? null : prior
    const stored = {
      ids: background ?? fallback?.backgroundSessionIds() ?? [],
      backfilled: backgroundBackfilled || (fallback?.backgroundBackfilled ?? false)
    }
    draft.sessionTabs = writes.sessionTabs.recorded
      ? agentSessionTabTableFromStored(
          writes.sessionTabs.tabs.map(({ tabId, sessionId }) => [tabId, sessionId]),
          stored
        )
      : null
    if (writes.sessionTabs.protection !== undefined) {
      replaceSessionTabProtectionState(draft, writes.sessionTabs.protection)
    } else {
      preserveUnreadableSessionTabsState(draft, draft)
    }
  }
}

/** Unreadable rows are derived at load and never written, so the draft shares them. */
export function copyAgentSessionStoreCache(state: AgentSessionStoreState): AgentSessionStoreState {
  return preserveInvalidRecordKeysState(state, {
    ...state,
    records: new Map(state.records),
    operations: new Map(state.operations),
    retiredClaimKeys: [...state.retiredClaimKeys],
    sessionTabs: state.sessionTabs?.clone() ?? null
  })
}

/** Decode every acknowledgement before atomically adopting only its keys. */
export function prepareAgentSessionStoreCachePatch(
  published: AgentSessionStoreState,
  acknowledgements: readonly AgentSessionStoreRowWrites[]
) {
  const recordIds = new Set<string>()
  const operationKeys = new Set<string>()
  for (const rows of acknowledgements) {
    if (rows.records.authoritativeRecords) {
      published.records.forEach((_entry, id) => recordIds.add(id))
    }
    if (rows.records.replaceUnreadable) {
      published.unreadableRecords.forEach((_entry, id) => recordIds.add(id))
      rows.records.replaceUnreadable.forEach(([id]) => recordIds.add(id))
    }
    rows.records.upsert.forEach(([id]) => recordIds.add(id))
    rows.records.remove.forEach((id) => recordIds.add(id))
    rows.records.unreadableRemove?.forEach((id) => recordIds.add(id))
    rows.records.unreadableUpsert?.forEach(([id]) => recordIds.add(id))
    rows.operations.upsert.forEach(([key]) => operationKeys.add(key))
    rows.operations.remove.forEach((key) => operationKeys.add(key))
  }
  const before: AgentSessionStoreState = {
    ...published,
    records: new Map(
      [...recordIds].flatMap((id) => {
        const row = published.records.get(id)
        return row ? [[id, row] as const] : []
      })
    ),
    operations: new Map(
      [...operationKeys].flatMap((key) => {
        const row = published.operations.get(key)
        return row ? [[key, row] as const] : []
      })
    )
  }
  const next = {
    ...before,
    records: new Map(before.records),
    operations: new Map(before.operations)
  }
  for (const rows of acknowledgements) {
    applyAgentSessionStoreCacheRows(next, rows)
  }
  for (const [id, row] of next.records) {
    const prior = before.records.get(id)
    if (prior && isDeepStrictEqual(prior, row)) {
      next.records.set(id, prior)
    }
  }
  for (const [key, row] of next.operations) {
    const prior = before.operations.get(key)
    if (prior && isDeepStrictEqual(prior, row)) {
      next.operations.set(key, prior)
    }
  }
  if (next.unreadableRecords !== before.unreadableRecords) {
    let anyChanged = next.unreadableRecords.size !== before.unreadableRecords.size
    for (const [id, entry] of next.unreadableRecords) {
      const prior = before.unreadableRecords.get(id)
      if (prior && isDeepStrictEqual(prior, entry)) {
        next.unreadableRecords.set(id, prior)
      } else {
        anyChanged = true
      }
    }
    if (!anyChanged) {
      next.unreadableRecords = before.unreadableRecords
    }
  }
  return { before, next, writes: agentSessionStoreRowChanges(before, next) }
}

export function adoptAgentSessionStoreCachePatch(
  published: AgentSessionStoreState,
  next: AgentSessionStoreState,
  writes: AgentSessionStoreRowWrites
): void {
  for (const [id] of writes.records.upsert) {
    published.records.set(id, next.records.get(id)!)
  }
  for (const id of writes.records.remove) {
    published.records.delete(id)
  }
  applyUnreadableRows(published, writes.records)
  for (const [key] of writes.operations.upsert) {
    published.operations.set(key, next.operations.get(key)!)
  }
  for (const key of writes.operations.remove) {
    published.operations.delete(key)
  }
  if (writes.sessionTabs !== null) {
    published.sessionTabs = next.sessionTabs
    replaceSessionTabProtectionState(published, readSessionTabProtectionSnapshot(next))
  }
  if (writes.retiredClaimKeys !== null) {
    published.retiredClaimKeys = next.retiredClaimKeys
  }
}

export function notifyAgentSessionStoreCacheChanges(
  before: AgentSessionStoreState,
  after: AgentSessionStoreState,
  writes: AgentSessionStoreRowWrites
): void {
  // Nobody to tell: build no scope.
  if (!sessionCrewChanges.hasListeners()) {
    return
  }
  const unreadableIds = [
    ...(writes.records.unreadableUpsert?.map(([id]) => id) ?? []),
    ...(writes.records.unreadableRemove ?? [])
  ]
  const topologyChanged =
    writes.sessionTabs !== null ||
    writes.records.remove.length > 0 ||
    unreadableIds.length > 0 ||
    writes.records.upsert.some(([id]) => {
      const previous = before.records.get(id)
      const next = after.records.get(id)
      return (
        !previous ||
        !next ||
        previous.lease.claimStatus !== next.lease.claimStatus ||
        previous.provider !== next.provider ||
        !isDeepStrictEqual(previous.location, next.location) ||
        !isDeepStrictEqual(previous.conversationCommand, next.conversationCommand)
      )
    })
  // A same-text user rename changes how a fork's divider names its source, so it counts.
  const renamed = writes.records.upsert
    .filter(([id]) => {
      const previous = before.records.get(id)
      const next = after.records.get(id)
      return (
        previous?.conversationName !== next?.conversationName ||
        previous?.conversationNameSource !== next?.conversationNameSource
      )
    })
    .map(([id]) => id)
  if (topologyChanged) {
    const affected = new Set([
      ...writes.records.remove,
      ...unreadableIds,
      ...writes.records.upsert.map(([id]) => id)
    ])
    if (writes.sessionTabs) {
      for (const id of [
        ...(before.sessionTabs?.sessionIds() ?? []),
        ...(after.sessionTabs?.sessionIds() ?? [])
      ]) {
        if (before.sessionTabs?.tabIdFor(id) !== after.sessionTabs?.tabIdFor(id)) {
          affected.add(id)
        }
      }
    }
    sessionCrewChanges.notify(
      Object.assign(new Set(['records'] as const), {
        recordIds: [...affected],
        trafficAddresses: new Set([...affected].map((id) => `orca_session_id:${id}`))
      })
    )
  } else if (renamed.length) {
    sessionCrewChanges.notify(Object.assign(new Set(['names'] as const), { recordIds: renamed }))
  }
}

export function agentSessionStoreCacheChanges(
  before: AgentSessionStoreState,
  after: AgentSessionStoreState,
  writes: AgentSessionStoreRowWrites
) {
  const unreadableChanged = before.unreadableRecords !== after.unreadableRecords
  return {
    senderIdentity: unreadableChanged || changesAgentSenderIdentity(before, after, writes),
    lineage:
      writes.records.remove.length > 0 ||
      unreadableChanged ||
      writes.records.upsert.some(
        ([id]) =>
          !isDeepStrictEqual(
            before.records.get(id)?.conversationCommand,
            after.records.get(id)?.conversationCommand
          )
      ),
    deaths: writes.records.upsert.flatMap(([id]) => {
      const death = after.records.get(id)?.lease.deathEvidence
      return death && !isDeepStrictEqual(before.records.get(id)?.lease.deathEvidence, death)
        ? [id]
        : []
    })
  }
}
